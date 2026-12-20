/**
 * EC2 forgotten-instance response path: live sweep -> deterministic detector ->
 * Ask proposal (case) -> MFA-authenticated approval -> Cedar + live re-check ->
 * StopInstances -> verify stopped -> explicit Undo (StartInstances) -> verify running.
 *
 * Safety model (docs/action-safety.md "Stop standalone EC2"):
 *  - only instances tagged credit-guard:opt-in=true are actionable; credit-guard:protected=true,
 *    instance-store roots, Auto Scaling / fleet / Spot members and stop-protected instances are refused;
 *  - every approval is bound to the case's proposal digest and is single-use (conditional writes);
 *  - the executor re-reads the instance and re-evaluates Cedar before any write and refuses on drift;
 *  - writes only happen inside a time-boxed arming window, otherwise the approval is recorded as a
 *    dry-run refusal; an unverified write holds the case so nothing else is attempted automatically.
 */
import { createHash } from 'node:crypto';
import * as cedar from '@cedar-policy/cedar-wasm/nodejs';
import { z } from 'zod';
import {
  NonEmptyIdSchema,
  SCHEMA_VERSION_V1,
  type AuthenticatedActor,
  type Ec2IncidentAssessment,
  type Ec2InstanceSpecs,
  type Ec2PriceCatalog,
  type MfaAssurance,
} from '@credit-guard/contracts';
import { pseudonymizeEc2InstanceId } from '@credit-guard/collectors';
import { evaluateEc2CreationIncident } from '@credit-guard/estimator';
import { appendDurableAuditEntry } from './audit-ledger.js';
import type { DynamoDbResponseStore } from './dynamodb-store.js';
import {
  CREDIT_GUARD_OPT_IN_TAG,
  CREDIT_GUARD_PROTECTED_TAG,
  type Ec2ActivityReader,
  type Ec2LiveClient,
  type Ec2PriceCatalogReader,
  type LiveEc2Instance,
} from './ec2-live.js';

export * from './ec2-case-schema.js';
import {
  EC2_CASE_ACTIVE_STATUSES,
  EC2_POLICY_VERSION,
  Ec2CaseRecordSchema,
  Ec2InventoryViewSchema,
  type Ec2CaseRecord,
  type Ec2CaseStatus,
  type Ec2CaseStore,
  type Ec2InventoryView,
} from './ec2-case-schema.js';

export type Ec2ResponseStore = DynamoDbResponseStore & Ec2CaseStore;

const sha256Hex = (input: string) => createHash('sha256').update(input).digest('hex');
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function isTruthy(value: string | undefined): boolean {
  return typeof value === 'string' && ['true', 'yes', '1'].includes(value.trim().toLowerCase());
}

export function classifyEc2Protection(tags: Readonly<Record<string, string>>): Ec2InventoryView['protection'] {
  if (isTruthy(tags[CREDIT_GUARD_PROTECTED_TAG])) return 'protected';
  if (isTruthy(tags[CREDIT_GUARD_OPT_IN_TAG])) return 'opted-in';
  return 'unmanaged';
}

function displayNameOf(tags: Readonly<Record<string, string>>): string | null {
  const raw = tags['Name'];
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[^A-Za-z0-9 ._:/-]/g, '').trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function safeTags(tags: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) {
    if (k.startsWith('credit-guard:')) out[k] = v.replace(/[^A-Za-z0-9 ._:-]/g, '').slice(0, 64);
  }
  return out;
}

export function buildEc2Specs(instance: LiveEc2Instance): Ec2InstanceSpecs {
  const warnings: string[] = [];
  if (instance.operatingSystem === null) {
    warnings.push('EC2 platform is not one Credit Guard prices (Linux, RHEL, Windows); no cost-based proposal.');
  }
  if (instance.tenancy !== 'shared') {
    warnings.push(`EC2 tenancy '${instance.tenancy}' is outside the priced shared-tenancy scope.`);
  }
  const ebsGb = instance.volumes.reduce((sum, v) => sum + v.sizeGb, 0);
  return {
    instanceType: instance.instanceType,
    operatingSystem: instance.operatingSystem ?? 'Linux',
    tenancy: instance.tenancy,
    rootDeviceType: instance.rootDeviceType,
    attachedEbsGb: ebsGb,
    ebsVolumeType: instance.volumes[0]?.volumeType ?? 'unknown',
    ...(instance.volumes.length > 0 ? { attachedEbsVolumes: instance.volumes.map((v) => ({ ...v })) } : {}),
    ebsDetailsComplete: instance.volumesComplete,
    stopProtectionKnown: instance.stopProtectionEnabled !== null,
    protectedTagDetected: classifyEc2Protection(instance.tags) === 'protected',
    ...(warnings.length > 0 ? { specsWarnings: warnings } : {}),
    elasticIpCount: instance.elasticIpCount,
    stopProtectionEnabled: instance.stopProtectionEnabled === true,
    managedByGroup: instance.managedByGroup,
    tags: safeTags(instance.tags),
  };
}

/** Activity window: the last four complete 5-minute buckets ending at least five minutes ago. */
export function ec2ActivityWindow(nowUtc: string): { startUtc: string; endUtc: string } {
  const bucket = 300_000;
  const endMs = Math.floor(Date.parse(nowUtc) / bucket) * bucket - bucket;
  return { startUtc: isoSeconds(endMs - 4 * bucket), endUtc: isoSeconds(endMs) };
}

export interface Ec2SweepOptions {
  readonly store: Ec2ResponseStore;
  readonly ec2: Ec2LiveClient;
  readonly activity: Ec2ActivityReader;
  readonly prices: Ec2PriceCatalogReader;
  readonly accountAlias: string;
  readonly region: string;
  readonly nowUtc: string;
  readonly onlyInstanceId?: string;
  readonly detectedVia?: 'eventbridge' | 'sweep';
  readonly maxInstances?: number;
  readonly minRunningAgeSeconds?: number;
  readonly proposalTtlSeconds?: number;
  readonly horizonHours?: number;
  readonly cooldownSeconds?: number;
  readonly notify?: (record: Ec2CaseRecord) => Promise<void>;
}

export interface Ec2SweepOutcome {
  readonly resourceId: string;
  readonly state: string;
  readonly protection: Ec2InventoryView['protection'];
  readonly assessmentStatus: string;
  readonly caseId: string | null;
  readonly created: boolean;
  readonly error: string | null;
}

function appendEvent(record: Ec2CaseRecord, status: Ec2CaseStatus, reason: string, atUtc: string): Ec2CaseRecord {
  const events = [...record.events, { atUtc, status, reason: reason.slice(0, 1000) }].slice(-40);
  return Ec2CaseRecordSchema.parse({
    ...record,
    status,
    version: record.version + 1,
    lastReason: reason.slice(0, 1000),
    events,
    updatedAtUtc: atUtc,
  });
}

async function reconcileCases(params: {
  readonly store: Ec2ResponseStore;
  readonly cases: readonly Ec2CaseRecord[];
  readonly liveById: ReadonlyMap<string, LiveEc2Instance>;
  readonly nowUtc: string;
}): Promise<void> {
  const nowMs = Date.parse(params.nowUtc);
  const olderThan = (atUtc: string | null, ms: number) => atUtc !== null && nowMs - Date.parse(atUtc) > ms;
  for (const record of params.cases) {
    const live = params.liveById.get(record.instanceId);
    let next: Ec2CaseRecord | null = null;
    // Recovery of an interrupted execution is audited; the plain read-back confirmations are not.
    let recovery: { phase: 'execute' | 'verification' | 'undo'; outcome: Parameters<typeof audit>[0]['outcome']; verification: Parameters<typeof audit>[0]['verification']; actorRef: string } | null = null;
    if (record.status === 'awaiting-approval' &&
        Date.parse(record.assessment.proposal!.expiresAtUtc) <= nowMs) {
      next = appendEvent(record, 'expired', 'Proposal expired without an approval decision.', params.nowUtc);
    } else if (record.status === 'stop-unverified' && live?.state === 'stopped') {
      next = appendEvent(record, 'stopped-verified', 'Later read-back confirmed the instance is stopped.', params.nowUtc);
    } else if (record.status === 'undo-unverified' && live?.state === 'running') {
      next = appendEvent(record, 'restored-verified', 'Later read-back confirmed the instance is running again.', params.nowUtc);
    } else if (record.status === 'approved' && olderThan(record.approvedAtUtc ?? record.updatedAtUtc, EC2_DISPATCH_WINDOW_MS)) {
      // The approval was recorded but the executor never claimed it. Nothing was written; it lapses
      // rather than being re-dispatched later without a fresh human decision.
      next = appendEvent(record, 'expired', 'Approval lapsed before the stop was dispatched; nothing was written. Approve a new proposal to act.', params.nowUtc);
      recovery = { phase: 'execute', outcome: 'denied-expired', verification: 'not-attempted', actorRef: record.approvedBy ?? 'system:ec2-sweep' };
    } else if (record.status === 'stopping' && olderThan(record.updatedAtUtc, EC2_STALE_EXECUTION_MS)) {
      const actorRef = record.approvedBy ?? 'system:ec2-sweep';
      if (live?.state === 'stopped') {
        next = appendEvent(record, 'stopped-verified', 'Recovered an interrupted stop: read-back confirms the instance is stopped.', params.nowUtc);
        recovery = { phase: 'verification', outcome: 'recovered-readback-verified-applied', verification: 'verified-applied', actorRef };
      } else if (live?.state === 'running') {
        next = appendEvent(record, 'refused', 'Recovered an interrupted stop: read-back shows the instance still running, so the stop was not applied. Nothing further is attempted automatically.', params.nowUtc);
        recovery = { phase: 'verification', outcome: 'recovered-readback-not-applied', verification: 'verified-not-applied', actorRef };
      } else {
        next = appendEvent(record, 'stop-unverified', `Interrupted stop: read-back state '${live?.state ?? 'unknown'}'; case held, later sweeps re-check.`, params.nowUtc);
        recovery = { phase: 'verification', outcome: 'held-ambiguous-write', verification: 'unknown', actorRef };
      }
    } else if (record.status === 'starting' && olderThan(record.updatedAtUtc, EC2_STALE_EXECUTION_MS)) {
      const actorRef = record.undoBy ?? 'system:ec2-sweep';
      if (live?.state === 'running') {
        next = appendEvent(record, 'restored-verified', 'Recovered an interrupted Undo: read-back confirms the instance is running.', params.nowUtc);
        recovery = { phase: 'undo', outcome: 'recovered-readback-verified-applied', verification: 'verified-applied', actorRef };
      } else if (live?.state === 'stopped') {
        next = appendEvent(record, 'stopped-verified', 'Recovered an interrupted Undo: read-back shows the instance still stopped, so the start was not applied. Request Undo again.', params.nowUtc);
        recovery = { phase: 'undo', outcome: 'recovered-readback-not-applied', verification: 'verified-not-applied', actorRef };
      } else {
        next = appendEvent(record, 'undo-unverified', `Interrupted Undo: read-back state '${live?.state ?? 'unknown'}'; case held, later sweeps re-check.`, params.nowUtc);
        recovery = { phase: 'undo', outcome: 'held-ambiguous-write', verification: 'unknown', actorRef };
      }
    } else if (record.status === 'undo-requested' && olderThan(record.undoAtUtc ?? record.updatedAtUtc, EC2_STALE_EXECUTION_MS)) {
      const actorRef = record.undoBy ?? 'system:ec2-sweep';
      if (live?.state === 'stopped') {
        next = appendEvent(record, 'stopped-verified', 'Undo request lapsed before it was dispatched; nothing was written. Request Undo again.', params.nowUtc);
        recovery = { phase: 'undo', outcome: 'denied-expired', verification: 'not-attempted', actorRef };
      } else if (live?.state === 'running') {
        next = appendEvent(record, 'restored-verified', 'Undo request lapsed, and read-back shows the instance already running (started outside the Guard).', params.nowUtc);
        recovery = { phase: 'undo', outcome: 'recovered-readback-verified-applied', verification: 'verified-applied', actorRef };
      }
    }
    if (next) {
      try {
        await params.store.replaceEc2CaseConditionally(record, next);
      } catch {
        // A concurrent writer moved the case; the next sweep re-reads it.
        continue;
      }
      if (recovery) {
        await audit({ store: params.store, record: next, actorRef: recovery.actorRef, phase: recovery.phase, outcome: recovery.outcome, verification: recovery.verification, reason: next.lastReason, atUtc: params.nowUtc }).catch(() => {});
      }
    }
  }
}

/**
 * Read-only sweep (plus case/view writes). Never mutates EC2.
 */
export async function runEc2Sweep(options: Ec2SweepOptions): Promise<readonly Ec2SweepOutcome[]> {
  const { store, accountAlias, region, nowUtc } = options;
  const maxInstances = Math.min(Math.max(options.maxInstances ?? 20, 1), 50);
  const instances = options.onlyInstanceId
    ? [await options.ec2.describeInstance(options.onlyInstanceId)].filter(
        (i): i is LiveEc2Instance => i !== null,
      )
    : await options.ec2.listInstances({ maxInstances });

  const existingViews = new Map(
    (await store.listEc2InventoryViews(accountAlias, region)).map((v) => [v.resourceId, v]),
  );
  const cases = await store.listEc2Cases(accountAlias, region);
  const liveById = new Map(instances.map((i) => [i.instanceId, i]));
  if (!options.onlyInstanceId) {
    await reconcileCases({ store, cases, liveById, nowUtc });
  }
  const freshCases = await store.listEc2Cases(accountAlias, region);

  const running = instances.filter((i) => i.state === 'running' && i.operatingSystem !== null);
  let catalog: Ec2PriceCatalog | null = null;
  let priceError: string | null = null;
  if (running.length > 0) {
    try {
      catalog = await options.prices.read({
        region,
        computeKeys: running.map((i) => ({
          instanceType: i.instanceType,
          operatingSystem: i.operatingSystem!,
          tenancy: i.tenancy,
        })),
        volumeTypes: running.flatMap((i) => i.volumes.map((v) => v.volumeType)),
        includePublicIpv4: running.some((i) => i.elasticIpCount > 0),
        nowUtc,
      });
    } catch (error) {
      priceError = error instanceof Error ? error.message.slice(0, 200) : 'price read failed';
    }
  }

  const outcomes: Ec2SweepOutcome[] = [];
  for (const instance of instances) {
    const resourceId = pseudonymizeEc2InstanceId(accountAlias, region, instance.instanceId);
    const protection = classifyEc2Protection(instance.tags);
    const previousView = existingViews.get(resourceId);
    const sameLaunch = previousView?.launchTimeUtc === instance.launchTimeUtc;
    const firstSeenUtc = sameLaunch && previousView ? previousView.firstSeenUtc : nowUtc;
    const detectedVia = sameLaunch && previousView ? previousView.detectedVia : (options.detectedVia ?? 'sweep');
    const launchToDetectSeconds =
      sameLaunch && previousView
        ? previousView.launchToDetectSeconds
        : Math.max(0, Math.floor((Date.parse(firstSeenUtc) - Date.parse(instance.launchTimeUtc)) / 1000));
    try {
      let assessment: Ec2IncidentAssessment | null = null;
      if (instance.state === 'running' && catalog !== null) {
        const specs = buildEc2Specs(instance);
        const obs = (state: LiveEc2Instance['state'], eventAtUtc: string, receivedAtUtc: string, tag: string) => ({
          schemaVersion: SCHEMA_VERSION_V1,
          observationKind: 'lifecycle' as const,
          observationId: `obs-ec2-${sha256Hex(`${resourceId}|${state}|${eventAtUtc}`).slice(0, 20)}`,
          sourceEventId: `describe-${tag}-${sha256Hex(`${resourceId}|${eventAtUtc}`).slice(0, 16)}`,
          source: 'ec2-describe-reconcile' as const,
          accountAlias,
          region,
          service: 'aws-ec2' as const,
          resourceId,
          state,
          eventAtUtc,
          receivedAtUtc,
          instanceSpecs: specs,
          creatorAttribution: { status: 'unknown' as const, principalAlias: null, evidenceRef: null },
          evidenceRefs: [`ec2-describe:${tag}`],
          isSynthetic: false,
        });
        const observations =
          instance.launchTimeUtc === nowUtc
            ? [obs('running', nowUtc, nowUtc, 'now')]
            : [
                obs('running', instance.launchTimeUtc, firstSeenUtc < instance.launchTimeUtc ? instance.launchTimeUtc : firstSeenUtc, 'launch'),
                obs('running', nowUtc, nowUtc, 'now'),
              ];
        const window = ec2ActivityWindow(nowUtc);
        let activitySnapshot: unknown;
        if (Date.parse(window.startUtc) >= Date.parse(instance.launchTimeUtc)) {
          const reading = await options.activity.read({ instanceId: instance.instanceId, ...window });
          if (reading.averageCpuPercent !== null) {
            const hours = (Date.parse(window.endUtc) - Date.parse(window.startUtc)) / 3_600_000;
            activitySnapshot = {
              schemaVersion: SCHEMA_VERSION_V1,
              accountAlias,
              region,
              resourceId,
              observedAtUtc: nowUtc,
              window,
              maxAgeSeconds: 900,
              averageCpuPercent: Number(reading.averageCpuPercent.toFixed(3)),
              networkBytesPerHour: Math.round(reading.networkBytesTotal / hours),
              sampleCount: reading.sampleCount,
              source: 'cloudwatch-ec2-metrics',
            };
          }
        }
        assessment = evaluateEc2CreationIncident({
          observations,
          intent: {
            schemaVersion: SCHEMA_VERSION_V1,
            intentRevision: 1,
            accountAlias,
            region,
            resourceId,
            service: 'aws-ec2',
            protectionStatus: protection,
            protectedWindows: [],
            plannedWorkWindows: [],
            optedInActions: protection === 'opted-in' ? ['stop-ec2-instance'] : [],
            expectedState: isTruthy(instance.tags['credit-guard:always-on']) ? 'running' : 'stopped',
            protectedTagKeys: [CREDIT_GUARD_PROTECTED_TAG],
            idlePolicy: {
              minRunningAgeSeconds: options.minRunningAgeSeconds ?? 1800,
              maxCpuPercentForIdle: 5,
              maxNetworkBytesPerHourForIdle: 5 * 1_048_576,
              minActivitySamples: 3,
              maxActivityAgeSeconds: 900,
            },
            updatedBy: 'credit-guard-discovery',
            updatedAtUtc: nowUtc,
          },
          referenceUtc: nowUtc,
          inventoryRecordedAtUtc: nowUtc,
          catalog,
          ...(activitySnapshot !== undefined ? { activitySnapshot } : {}),
          horizonHours: options.horizonHours ?? 12,
          policyVersion: EC2_POLICY_VERSION,
          proposalTtlSeconds: options.proposalTtlSeconds ?? 3600,
        });
      }

      // Key on the instance, not its launch: Undo (StartInstances) gives the same
      // instance a new LaunchTime, which must not reset the operator's cooldown.
      const instanceCases = freshCases.filter((c) => c.resourceId === resourceId);
      const active = instanceCases.find((c) =>
        (EC2_CASE_ACTIVE_STATUSES as readonly string[]).includes(c.status),
      );
      // Respect the operator: after Decline or Undo, stay quiet for the long cooldown.
      // After an expiry or a refusal (e.g. dry-run), re-propose after a short pause.
      const longCooldownMs = (options.cooldownSeconds ?? 6 * 3600) * 1000;
      const shortCooldownMs = 15 * 60 * 1000;
      const recent = instanceCases.some((c) => {
        const ageMs = Date.parse(nowUtc) - Date.parse(c.updatedAtUtc);
        return c.status === 'declined' || c.status === 'restored-verified'
          ? ageMs < longCooldownMs
          : ageMs < shortCooldownMs;
      });
      let caseId: string | null = active?.caseId ?? null;
      let created = false;
      if (assessment?.proposal && assessment.status === 'awaiting-approval' && !active && !recent) {
        const record = Ec2CaseRecordSchema.parse({
          schemaVersion: SCHEMA_VERSION_V1,
          caseId: assessment.proposal.proposalId,
          incidentId: assessment.incidentId,
          accountAlias,
          region,
          resourceId,
          instanceId: instance.instanceId,
          displayName: displayNameOf(instance.tags),
          instanceType: instance.instanceType,
          launchTimeUtc: instance.launchTimeUtc,
          assessment,
          status: 'awaiting-approval',
          version: 1,
          approvedBy: null,
          approvedAtUtc: null,
          mfaAssurance: null,
          undoBy: null,
          undoAtUtc: null,
          lastReason: assessment.proposalDecisionReason.slice(0, 1000),
          events: [{ atUtc: nowUtc, status: 'awaiting-approval', reason: 'Idle opted-in instance; stop proposed (Ask mode).' }],
          createdAtUtc: nowUtc,
          updatedAtUtc: nowUtc,
        });
        try {
          await store.putEc2CaseIfAbsent(record);
          caseId = record.caseId;
          created = true;
          if (options.notify) {
            try {
              await options.notify(record);
            } catch {
              // Notification failures never block the durable case.
            }
          }
        } catch {
          caseId = record.caseId;
        }
      }

      const view = Ec2InventoryViewSchema.parse({
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias,
        region,
        resourceId,
        instanceId: instance.instanceId,
        displayName: displayNameOf(instance.tags),
        instanceType: instance.instanceType,
        state: instance.state,
        launchTimeUtc: instance.launchTimeUtc,
        protection,
        runningHourlyUsd: assessment ? assessment.inventoryItem.totalHourlyRunningUsd.displayUsd : null,
        stoppedResidualHourlyUsd: assessment ? assessment.inventoryItem.residualHourlyStoppedUsd.displayUsd : null,
        assessmentStatus: assessment
          ? assessment.status
          : instance.state === 'running'
            ? priceError
              ? 'price-unavailable'
              : instance.operatingSystem === null
                ? 'unsupported-platform'
                : 'price-unavailable'
            : `not-running:${instance.state}`,
        explanation: (assessment
          ? assessment.explanation
          : instance.state === 'running'
            ? `Running ${instance.instanceType}; live on-demand price could not be read${priceError ? ` (${priceError})` : ''}, so no cost-based proposal is made.`
            : `Instance is ${instance.state}; no compute charge while not running.`
        ).slice(0, 2000),
        blockedReasons: (assessment?.blockedReasons ?? []).slice(0, 8).map((r) => r.slice(0, 500)),
        detectedVia,
        firstSeenUtc,
        launchToDetectSeconds,
        lastSweepUtc: nowUtc,
        openCaseId: caseId,
      });
      await store.putEc2InventoryView(view);
      outcomes.push({
        resourceId,
        state: instance.state,
        protection,
        assessmentStatus: view.assessmentStatus,
        caseId,
        created,
        error: null,
      });
    } catch (error) {
      outcomes.push({
        resourceId,
        state: instance.state,
        protection,
        assessmentStatus: 'error',
        caseId: null,
        created: false,
        error: error instanceof Error ? error.message.slice(0, 300) : 'EC2 sweep failed',
      });
    }
  }
  return outcomes;
}

// ---------------------------------------------------------------------------
// Cedar policy for EC2 stop / start
// ---------------------------------------------------------------------------

const EC2_CEDAR_CONTEXT = {
  type: 'Record' as const,
  attributes: {
    accountAlias: { type: 'String' as const, required: true },
    region: { type: 'String' as const, required: true },
    policyVersion: { type: 'String' as const, required: true },
    armed: { type: 'Boolean' as const, required: true },
    protectionStatus: { type: 'String' as const, required: true },
    liveState: { type: 'String' as const, required: true },
    rootDeviceType: { type: 'String' as const, required: true },
    managedByGroup: { type: 'Boolean' as const, required: true },
    stopProtectionEnabled: { type: 'Boolean' as const, required: true },
    launchMatchesProposal: { type: 'Boolean' as const, required: true },
    stoppedByCreditGuard: { type: 'Boolean' as const, required: true },
  },
};

export const CREDIT_GUARD_EC2_CEDAR_SCHEMA = {
  CreditGuard: {
    entityTypes: { Operator: {}, Ec2Target: {} },
    actions: {
      'stop-ec2-instance': {
        appliesTo: { principalTypes: ['Operator'], resourceTypes: ['Ec2Target'], context: EC2_CEDAR_CONTEXT },
      },
      'start-ec2-instance': {
        appliesTo: { principalTypes: ['Operator'], resourceTypes: ['Ec2Target'], context: EC2_CEDAR_CONTEXT },
      },
    },
  },
} satisfies cedar.SchemaJson<string>;

export function buildEc2CedarPolicyText(params: { readonly accountAlias: string; readonly region: string }): string {
  const both = 'action in [CreditGuard::Action::"stop-ec2-instance", CreditGuard::Action::"start-ec2-instance"]';
  return `
@id("ec2-forbid-disarmed")
forbid (principal, ${both}, resource is CreditGuard::Ec2Target) when { context.armed == false };
@id("ec2-forbid-not-opted-in")
forbid (principal, ${both}, resource is CreditGuard::Ec2Target) when { context.protectionStatus != "opted-in" };
@id("ec2-forbid-managed-group")
forbid (principal, ${both}, resource is CreditGuard::Ec2Target) when { context.managedByGroup == true };
@id("ec2-forbid-instance-store")
forbid (principal, ${both}, resource is CreditGuard::Ec2Target) when { context.rootDeviceType != "ebs" };
@id("ec2-forbid-launch-drift")
forbid (principal, ${both}, resource is CreditGuard::Ec2Target) when { context.launchMatchesProposal == false };
@id("ec2-forbid-stop-protection")
forbid (principal, action == CreditGuard::Action::"stop-ec2-instance", resource is CreditGuard::Ec2Target) when { context.stopProtectionEnabled == true };
@id("ec2-permit-operator-stop")
permit (principal is CreditGuard::Operator, action == CreditGuard::Action::"stop-ec2-instance", resource is CreditGuard::Ec2Target)
when { context.accountAlias == "${params.accountAlias}" && context.region == "${params.region}" && context.policyVersion == "${EC2_POLICY_VERSION}" && context.liveState == "running" };
@id("ec2-permit-operator-undo-start")
permit (principal is CreditGuard::Operator, action == CreditGuard::Action::"start-ec2-instance", resource is CreditGuard::Ec2Target)
when { context.accountAlias == "${params.accountAlias}" && context.region == "${params.region}" && context.policyVersion == "${EC2_POLICY_VERSION}" && context.liveState == "stopped" && context.stoppedByCreditGuard == true };
`.trim();
}

export interface Ec2CedarRequest {
  readonly action: 'stop-ec2-instance' | 'start-ec2-instance';
  /** Deployment scope the policy is written for (never taken from the request). */
  readonly policyScope: { readonly accountAlias: string; readonly region: string };
  /** Scope recorded on the case being executed. */
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly armed: boolean;
  readonly live: LiveEc2Instance;
  readonly proposalLaunchTimeUtc: string;
  readonly stoppedByCreditGuard: boolean;
}

export function evaluateEc2Cedar(req: Ec2CedarRequest): { readonly permit: boolean; readonly reasons: readonly string[] } {
  try {
    const policyText = buildEc2CedarPolicyText(req.policyScope);
    const validation = cedar.validate({
      validationSettings: { mode: 'strict' },
      schema: CREDIT_GUARD_EC2_CEDAR_SCHEMA,
      policies: { staticPolicies: policyText },
    });
    if (validation.type === 'failure' || validation.validationErrors.length > 0) {
      return { permit: false, reasons: ['cedar-ec2-policy-invalid'] };
    }
    const answer = cedar.isAuthorized({
      principal: { type: 'CreditGuard::Operator', id: 'operator' },
      action: { type: 'CreditGuard::Action', id: req.action },
      resource: { type: 'CreditGuard::Ec2Target', id: req.resourceId },
      context: {
        accountAlias: req.accountAlias,
        region: req.region,
        policyVersion: EC2_POLICY_VERSION,
        armed: req.armed,
        protectionStatus: classifyEc2Protection(req.live.tags),
        liveState: req.live.state,
        rootDeviceType: req.live.rootDeviceType,
        managedByGroup: req.live.managedByGroup,
        stopProtectionEnabled: req.live.stopProtectionEnabled !== false,
        launchMatchesProposal: req.live.launchTimeUtc === req.proposalLaunchTimeUtc,
        stoppedByCreditGuard: req.stoppedByCreditGuard,
      },
      schema: CREDIT_GUARD_EC2_CEDAR_SCHEMA,
      policies: { staticPolicies: policyText },
      entities: [
        { uid: { type: 'CreditGuard::Operator', id: 'operator' }, attrs: {}, parents: [] },
        { uid: { type: 'CreditGuard::Ec2Target', id: req.resourceId }, attrs: {}, parents: [] },
      ],
    });
    if (answer.type === 'failure') return { permit: false, reasons: ['cedar-engine-error'] };
    if (answer.response.diagnostics.errors.length > 0) return { permit: false, reasons: ['cedar-runtime-error'] };
    return answer.response.decision === 'allow'
      ? { permit: true, reasons: answer.response.diagnostics.reason }
      : {
          permit: false,
          reasons: answer.response.diagnostics.reason.length > 0 ? answer.response.diagnostics.reason : ['no-permit-matched'],
        };
  } catch {
    return { permit: false, reasons: ['cedar-ec2-exception'] };
  }
}

// ---------------------------------------------------------------------------
// Approval decisions (approval endpoint; never touches EC2)
// ---------------------------------------------------------------------------

export const Ec2DecisionRequestSchema = z
  .object({
    kind: z.literal('ec2'),
    action: z.enum(['approve', 'decline', 'undo']),
    caseId: NonEmptyIdSchema,
    proposalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type Ec2DecisionRequest = z.infer<typeof Ec2DecisionRequestSchema>;

export interface Ec2DecisionResult {
  readonly accepted: boolean;
  readonly outcome: string;
  readonly operationKey: string | null;
  readonly outboxId: null;
  readonly callbackDelivered: boolean;
}

const refuse = (outcome: string): Ec2DecisionResult => ({
  accepted: false,
  outcome,
  operationKey: null,
  outboxId: null,
  callbackDelivered: false,
});

async function audit(params: {
  readonly store: Ec2ResponseStore;
  readonly record: Ec2CaseRecord;
  readonly actorRef: string;
  readonly phase: 'approval' | 'execute' | 'verification' | 'undo';
  readonly outcome: Parameters<typeof appendDurableAuditEntry>[0]['outcome'];
  readonly verification: Parameters<typeof appendDurableAuditEntry>[0]['verificationState'];
  readonly reason: string;
  readonly atUtc: string;
  readonly mfaAssurance?: MfaAssurance;
}): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await appendDurableAuditEntry({
        store: params.store,
        correlationId: params.record.caseId,
        accountAlias: params.record.accountAlias,
        region: params.record.region,
        resourceId: params.record.resourceId,
        actorOrPolicyRef: params.actorRef,
        phase: params.phase,
        operationKey: `op-ec2-${params.phase}-${params.record.caseId}`,
        proposalDigest: params.record.assessment.proposal!.proposalDigest,
        outcome: params.outcome,
        verificationState: params.verification,
        ...(params.mfaAssurance ? { mfaAssurance: params.mfaAssurance } : {}),
        reason: params.reason.slice(0, 900),
        recordedAtUtc: params.atUtc,
      });
      return;
    } catch {
      // Sequence race with another writer: re-read the head and retry.
    }
  }
}

export async function decideEc2Case(params: {
  readonly store: Ec2ResponseStore;
  readonly actor: AuthenticatedActor;
  readonly request: unknown;
  readonly accountAlias: string;
  readonly region: string;
  readonly nowUtc: string;
  readonly invokeExecutor: (payload: { readonly ec2Action: 'stop' | 'start'; readonly caseId: string }) => Promise<void>;
}): Promise<Ec2DecisionResult> {
  const parsed = Ec2DecisionRequestSchema.safeParse(params.request);
  if (!parsed.success) return refuse('denied-untrusted-command');
  const req = parsed.data;
  const record = await params.store.getEc2Case(params.accountAlias, params.region, req.caseId);
  if (!record) return refuse('denied-missing-trusted-state');
  if (record.accountAlias !== params.actor.accountAlias) return refuse('denied-wrong-account');
  const proposal = record.assessment.proposal!;
  if (proposal.proposalDigest !== req.proposalDigest) return refuse('denied-digest-mismatch');

  const isApprover = params.actor.roles.some((r) => r === 'credit-guard:approver' || r === 'credit-guard:operator');
  const canUndo = isApprover || params.actor.roles.includes('credit-guard:undo-operator');
  const actorRef = params.actor.actorId;
  const mfa = params.actor.mfaAssurance;

  if (req.action === 'approve' || req.action === 'decline') {
    if (!isApprover) return refuse('denied-unauthenticated-actor');
    if (record.status !== 'awaiting-approval') return refuse('denied-approval-already-consumed');
    if (Date.parse(proposal.expiresAtUtc) <= Date.parse(params.nowUtc)) {
      try {
        await params.store.replaceEc2CaseConditionally(
          record,
          appendEvent(record, 'expired', 'Approval arrived after the proposal expired.', params.nowUtc),
        );
      } catch {
        // already moved
      }
      return refuse('denied-expired');
    }
    const status: Ec2CaseStatus = req.action === 'approve' ? 'approved' : 'declined';
    const next = Ec2CaseRecordSchema.parse({
      ...appendEvent(
        record,
        status,
        req.action === 'approve'
          ? 'Operator approved the exact stop proposal with MFA.'
          : 'Operator declined; the instance is left running.',
        params.nowUtc,
      ),
      approvedBy: actorRef,
      approvedAtUtc: params.nowUtc,
      mfaAssurance: mfa ?? null,
    });
    try {
      await params.store.replaceEc2CaseConditionally(record, next);
    } catch {
      return refuse('denied-approval-already-consumed');
    }
    await audit({
      store: params.store,
      record: next,
      actorRef,
      phase: 'approval',
      outcome: req.action === 'approve' ? 'investigation-recorded' : 'denied-declined',
      verification: 'not-attempted',
      reason: next.lastReason,
      atUtc: params.nowUtc,
      ...(mfa ? { mfaAssurance: mfa } : {}),
    });
    if (req.action === 'approve') {
      await params.invokeExecutor({ ec2Action: 'stop', caseId: record.caseId });
    }
    return {
      accepted: true,
      outcome: req.action === 'approve' ? 'approved-dispatched' : 'declined',
      operationKey: `op-ec2-execute-${record.caseId}`,
      outboxId: null,
      callbackDelivered: req.action === 'approve',
    };
  }

  // undo
  if (!canUndo) return refuse('denied-unauthenticated-actor');
  if (record.status !== 'stopped-verified') return refuse('denied-undo-already-consumed');
  const next = Ec2CaseRecordSchema.parse({
    ...appendEvent(record, 'undo-requested', 'Operator requested Undo (start the instance again) with MFA.', params.nowUtc),
    undoBy: actorRef,
    undoAtUtc: params.nowUtc,
  });
  try {
    await params.store.replaceEc2CaseConditionally(record, next);
  } catch {
    return refuse('denied-undo-already-consumed');
  }
  await audit({
    store: params.store,
    record: next,
    actorRef,
    phase: 'undo',
    outcome: 'investigation-recorded',
    verification: 'not-attempted',
    reason: next.lastReason,
    atUtc: params.nowUtc,
    ...(mfa ? { mfaAssurance: mfa } : {}),
  });
  await params.invokeExecutor({ ec2Action: 'start', caseId: record.caseId });
  return {
    accepted: true,
    outcome: 'undo-dispatched',
    operationKey: `op-ec2-undo-${record.caseId}`,
    outboxId: null,
    callbackDelivered: true,
  };
}

// ---------------------------------------------------------------------------
// Executor (scoped executor role; the only code that calls Stop/StartInstances)
// ---------------------------------------------------------------------------

/**
 * EC2 arming is separate from the Lambda kill switch: CREDIT_GUARD_EC2_ARMED=true plus the shared
 * time-boxed window (at most 60 minutes). Lambda writes still need CREDIT_GUARD_MUTATIONS_ENABLED.
 */
export interface Ec2ArmingState {
  readonly ec2Armed: boolean;
  readonly armedAtUtc?: string;
  readonly armedUntilUtc?: string;
}

export function isEc2ArmingWindowOpen(arming: Ec2ArmingState, nowUtc: string): boolean {
  if (!arming.ec2Armed || !arming.armedAtUtc || !arming.armedUntilUtc) return false;
  const now = Date.parse(nowUtc);
  const at = Date.parse(arming.armedAtUtc);
  const until = Date.parse(arming.armedUntilUtc);
  if (!Number.isFinite(at) || !Number.isFinite(until) || until <= at) return false;
  if (until - at > 60 * 60 * 1000) return false;
  return now >= at && now < until;
}

/** The trusted brake and dry-run switches, read fresh from CONTROL# before every EC2 write. */
export interface Ec2TrustedControl {
  readonly globalPause: boolean;
  readonly dryRun: boolean;
}

/** An approval (or Undo request) must reach the executor within this window, or it lapses. */
export const EC2_DISPATCH_WINDOW_MS = 10 * 60 * 1000;
/** A claimed write (stopping / starting) older than this is resolved by the sweep from live state. */
export const EC2_STALE_EXECUTION_MS = 15 * 60 * 1000;

export interface Ec2ExecutorDeps {
  readonly store: Ec2ResponseStore;
  readonly ec2: Ec2LiveClient;
  readonly accountAlias: string;
  readonly region: string;
  readonly arming: Ec2ArmingState;
  /**
   * Reads the install's trusted control state. `null` (missing) or a throw (unreadable) refuses the
   * write: the executor fails closed. `globalPause` or `dryRun` also refuse.
   */
  readonly loadControl: () => Promise<Ec2TrustedControl | null>;
  readonly clock: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
}

export interface Ec2ExecutionResult {
  readonly caseId: string;
  readonly status: Ec2CaseStatus;
  readonly reason: string;
}

async function waitForState(
  deps: Ec2ExecutorDeps,
  instanceId: string,
  wanted: 'stopped' | 'running',
): Promise<LiveEc2Instance | null> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const interval = deps.pollIntervalMs ?? 5000;
  const deadline = Date.now() + (deps.maxWaitMs ?? 150_000);
  let last: LiveEc2Instance | null = null;
  for (;;) {
    last = await deps.ec2.describeInstance(instanceId);
    if (last?.state === wanted) return last;
    if (Date.now() + interval > deadline) return last;
    await sleep(interval);
  }
}

async function transition(
  deps: Ec2ExecutorDeps,
  record: Ec2CaseRecord,
  status: Ec2CaseStatus,
  reason: string,
): Promise<Ec2CaseRecord> {
  const next = appendEvent(record, status, reason, deps.clock());
  await deps.store.replaceEc2CaseConditionally(record, next);
  return next;
}

type ControlGate =
  | { readonly kind: 'open' }
  | { readonly kind: 'closed'; readonly outcome: 'denied-dry-run-or-paused' | 'denied-missing-trusted-state'; readonly reason: string };

async function checkTrustedControl(deps: Ec2ExecutorDeps): Promise<ControlGate> {
  let control: Ec2TrustedControl | null;
  try {
    control = await deps.loadControl();
  } catch (error) {
    const name = error instanceof Error ? error.name : 'error';
    return { kind: 'closed', outcome: 'denied-missing-trusted-state', reason: `trusted control state could not be read (${name}); failing closed` };
  }
  if (!control) {
    return { kind: 'closed', outcome: 'denied-missing-trusted-state', reason: 'trusted control state is missing; failing closed' };
  }
  if (control.globalPause) {
    return { kind: 'closed', outcome: 'denied-dry-run-or-paused', reason: 'the emergency brake (global pause) is on' };
  }
  if (control.dryRun) {
    return { kind: 'closed', outcome: 'denied-dry-run-or-paused', reason: 'the trusted control is in dry-run' };
  }
  return { kind: 'open' };
}

export async function executeEc2Stop(deps: Ec2ExecutorDeps, caseId: string): Promise<Ec2ExecutionResult> {
  const record = await deps.store.getEc2Case(deps.accountAlias, deps.region, caseId);
  if (!record) return { caseId, status: 'refused', reason: 'Case not found in trusted store.' };
  if (record.status !== 'approved' || record.approvedBy === null) {
    return { caseId, status: record.status, reason: `Case is '${record.status}', not approved; nothing executed.` };
  }
  const actorRef = record.approvedBy;
  const nowUtc = deps.clock();
  const nowMs = Date.parse(nowUtc);
  // A03 freshness, re-checked immediately before any write: the proposal must still be live and
  // the approval must have reached the executor promptly.
  const expiresMs = Date.parse(record.assessment.proposal!.expiresAtUtc);
  const approvedMs = record.approvedAtUtc ? Date.parse(record.approvedAtUtc) : Number.NaN;
  if (!(nowMs < expiresMs) || !Number.isFinite(approvedMs) || nowMs - approvedMs > EC2_DISPATCH_WINDOW_MS) {
    const reason = !(nowMs < expiresMs)
      ? `Denied (A03): proposal expired at ${record.assessment.proposal!.expiresAtUtc} before the stop ran; nothing was written.`
      : 'Denied (A03): the approval lapsed before the stop ran (over 10 minutes); nothing was written. Approve a new proposal to act.';
    const next = await transition(deps, record, 'expired', reason);
    await audit({ store: deps.store, record: next, actorRef, phase: 'execute', outcome: 'denied-expired', verification: 'not-attempted', reason, atUtc: nowUtc });
    return { caseId, status: next.status, reason };
  }
  // A02: the emergency brake and dry-run switches are re-read before every write.
  const gate = await checkTrustedControl(deps);
  if (gate.kind === 'closed') {
    const reason = `Dry-run / brake: ${gate.reason}, so the approved stop was recorded but not executed; zero AWS writes.`;
    const next = await transition(deps, record, 'refused', reason);
    await audit({ store: deps.store, record: next, actorRef, phase: 'execute', outcome: gate.outcome, verification: 'not-attempted', reason, atUtc: nowUtc });
    return { caseId, status: next.status, reason };
  }
  const live = await deps.ec2.describeInstance(record.instanceId);
  if (!live) {
    const next = await transition(deps, record, 'refused', 'Instance no longer exists; nothing executed.');
    await audit({ store: deps.store, record: next, actorRef, phase: 'execute', outcome: 'denied-missing-trusted-state', verification: 'not-attempted', reason: next.lastReason, atUtc: nowUtc });
    return { caseId, status: next.status, reason: next.lastReason };
  }
  const armed = isEc2ArmingWindowOpen(deps.arming, nowUtc);
  const decision = evaluateEc2Cedar({
    action: 'stop-ec2-instance',
    policyScope: { accountAlias: deps.accountAlias, region: deps.region },
    accountAlias: record.accountAlias,
    region: record.region,
    resourceId: record.resourceId,
    armed,
    live,
    proposalLaunchTimeUtc: record.launchTimeUtc,
    stoppedByCreditGuard: false,
  });
  if (!decision.permit) {
    const dry = !armed;
    const reason = dry
      ? `Dry-run: mutations are disarmed, so the approved stop was recorded but not executed (Cedar: ${decision.reasons.join(', ')}).`
      : `Refused by Cedar after live re-check: ${decision.reasons.join(', ')}.`;
    const next = await transition(deps, record, 'refused', reason);
    await audit({ store: deps.store, record: next, actorRef, phase: 'execute', outcome: dry ? 'denied-dry-run-or-paused' : 'denied-cedar-policy', verification: 'not-attempted', reason, atUtc: nowUtc });
    return { caseId, status: next.status, reason };
  }
  // Single-flight: claim the case before the write.
  const claimed = await transition(deps, record, 'stopping', 'Cedar permitted after live re-check; StopInstances sent.');
  try {
    await deps.ec2.stopInstance(record.instanceId);
  } catch (error) {
    const msg = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'StopInstances failed';
    const readBack = await deps.ec2.describeInstance(record.instanceId).catch(() => null);
    const status: Ec2CaseStatus = readBack?.state === 'running' ? 'refused' : 'stop-unverified';
    const next = await transition(deps, claimed, status, `StopInstances error (${msg}); read-back state '${readBack?.state ?? 'unknown'}'.`);
    await audit({ store: deps.store, record: next, actorRef, phase: 'execute', outcome: status === 'refused' ? 'recovered-readback-not-applied' : 'held-ambiguous-write', verification: status === 'refused' ? 'verified-not-applied' : 'unknown', reason: next.lastReason, atUtc: deps.clock() });
    return { caseId, status: next.status, reason: next.lastReason };
  }
  const after = await waitForState(deps, record.instanceId, 'stopped');
  if (after?.state === 'stopped') {
    const reason = `Verified stopped by read-back. Compute charges end; residual EBS continues at about $${record.assessment.inventoryItem.residualHourlyStoppedUsd.displayUsd}/hr. Undo starts it again (public IP may change).`;
    const next = await transition(deps, claimed, 'stopped-verified', reason);
    await audit({ store: deps.store, record: next, actorRef, phase: 'verification', outcome: 'executed-verified', verification: 'verified-applied', reason, atUtc: deps.clock() });
    return { caseId, status: next.status, reason };
  }
  const reason = `StopInstances accepted but read-back shows '${after?.state ?? 'unknown'}' within the wait window; case held, the next sweep re-checks.`;
  const next = await transition(deps, claimed, 'stop-unverified', reason);
  await audit({ store: deps.store, record: next, actorRef, phase: 'verification', outcome: 'held-ambiguous-write', verification: 'attempted-unverified', reason, atUtc: deps.clock() });
  return { caseId, status: next.status, reason };
}

export async function executeEc2Start(deps: Ec2ExecutorDeps, caseId: string): Promise<Ec2ExecutionResult> {
  const record = await deps.store.getEc2Case(deps.accountAlias, deps.region, caseId);
  if (!record) return { caseId, status: 'refused', reason: 'Case not found in trusted store.' };
  if (record.status !== 'undo-requested' || record.undoBy === null) {
    return { caseId, status: record.status, reason: `Case is '${record.status}', not undo-requested; nothing executed.` };
  }
  const actorRef = record.undoBy;
  const nowUtc = deps.clock();
  const undoMs = record.undoAtUtc ? Date.parse(record.undoAtUtc) : Number.NaN;
  if (!Number.isFinite(undoMs) || Date.parse(nowUtc) - undoMs > EC2_DISPATCH_WINDOW_MS) {
    const reason = 'Undo not executed: the Undo request lapsed before it ran (over 10 minutes); nothing was written. The case stays stopped; request Undo again.';
    const next = await transition(deps, record, 'stopped-verified', reason);
    await audit({ store: deps.store, record: next, actorRef, phase: 'undo', outcome: 'denied-expired', verification: 'not-attempted', reason, atUtc: nowUtc });
    return { caseId, status: next.status, reason };
  }
  const gate = await checkTrustedControl(deps);
  if (gate.kind === 'closed') {
    const reason = `Undo not executed: ${gate.reason}; zero AWS writes. The case stays stopped; clear it and request Undo again.`;
    const next = await transition(deps, record, 'stopped-verified', reason);
    await audit({ store: deps.store, record: next, actorRef, phase: 'undo', outcome: gate.outcome, verification: 'not-attempted', reason, atUtc: nowUtc });
    return { caseId, status: next.status, reason };
  }
  const live = await deps.ec2.describeInstance(record.instanceId);
  const stoppedByCreditGuard = record.events.some((e) => e.status === 'stopped-verified');
  const armed = isEc2ArmingWindowOpen(deps.arming, nowUtc);
  const decision = live
    ? evaluateEc2Cedar({
        action: 'start-ec2-instance',
        policyScope: { accountAlias: deps.accountAlias, region: deps.region },
        accountAlias: record.accountAlias,
        region: record.region,
        resourceId: record.resourceId,
        armed,
        live,
        proposalLaunchTimeUtc: record.launchTimeUtc,
        stoppedByCreditGuard,
      })
    : { permit: false, reasons: ['instance-missing'] };
  if (!decision.permit) {
    const reason = !armed
      ? `Undo not executed: mutations are disarmed (Cedar: ${decision.reasons.join(', ')}). The case stays stopped; arm and request Undo again.`
      : `Undo refused after live re-check (state '${live?.state ?? 'missing'}'): ${decision.reasons.join(', ')}.`;
    // Return to stopped-verified so a later, armed Undo can be requested again.
    const next = await transition(deps, record, 'stopped-verified', reason);
    await audit({ store: deps.store, record: next, actorRef, phase: 'undo', outcome: !armed ? 'denied-dry-run-or-paused' : 'denied-cedar-policy', verification: 'not-attempted', reason, atUtc: nowUtc });
    return { caseId, status: next.status, reason };
  }
  const claimed = await transition(deps, record, 'starting', 'Cedar permitted Undo after live re-check; StartInstances sent.');
  try {
    await deps.ec2.startInstance(record.instanceId);
  } catch (error) {
    const msg = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'StartInstances failed';
    const next = await transition(deps, claimed, 'undo-unverified', `StartInstances error (${msg}); case held for read-back.`);
    await audit({ store: deps.store, record: next, actorRef, phase: 'undo', outcome: 'held-ambiguous-write', verification: 'unknown', reason: next.lastReason, atUtc: deps.clock() });
    return { caseId, status: next.status, reason: next.lastReason };
  }
  const after = await waitForState(deps, record.instanceId, 'running');
  if (after?.state === 'running') {
    const reason = 'Undo verified: the instance is running again (read-back).';
    const next = await transition(deps, claimed, 'restored-verified', reason);
    await audit({ store: deps.store, record: next, actorRef, phase: 'undo', outcome: 'executed-verified', verification: 'verified-applied', reason, atUtc: deps.clock() });
    return { caseId, status: next.status, reason };
  }
  const reason = `StartInstances accepted but read-back shows '${after?.state ?? 'unknown'}'; case held, the next sweep re-checks.`;
  const next = await transition(deps, claimed, 'undo-unverified', reason);
  await audit({ store: deps.store, record: next, actorRef, phase: 'undo', outcome: 'held-ambiguous-write', verification: 'attempted-unverified', reason, atUtc: deps.clock() });
  return { caseId, status: next.status, reason };
}
