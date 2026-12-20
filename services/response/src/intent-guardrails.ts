import { parseWorkloadIntent, type WorkloadIntent } from '@credit-guard/contracts';
import type { DynamoDbResponseStore } from './dynamodb-store.js';

/**
 * FR-02 / FR-17: operator guardrail edits from the dashboard.
 *
 * The dashboard may only make the Guard MORE conservative for a workload:
 * - declare a future planned-work window (matching usage opens no actionable incident),
 * - declare a future protected window (no action may be proposed or executed), or
 * - mark the workload protected (Cedar refuses every action on it).
 *
 * Anything that loosens protection (removing windows, opting actions in,
 * changing baselines or thresholds) stays in the reviewed bootstrap CLI path.
 * Every accepted edit bumps intentRevision and records the authenticated actor.
 */

export const MAX_GUARDRAIL_WINDOW_HOURS = 24 * 7;
export const MAX_GUARDRAIL_LEAD_DAYS = 30;
export const GUARDRAIL_EDITOR_ROLE = 'credit-guard:approver';

export interface ConservativeIntentChange {
  readonly addPlannedWorkWindow?: { readonly startUtc: string; readonly endUtc: string };
  readonly addProtectedWindow?: { readonly startUtc: string; readonly endUtc: string };
  readonly markProtected?: true;
}

export interface ConservativeIntentResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly intent: WorkloadIntent | null;
  readonly changes: readonly string[];
}

function validateWindow(
  label: string,
  window: { readonly startUtc: string; readonly endUtc: string },
  nowUtc: string,
): string | null {
  const start = Date.parse(window.startUtc);
  const end = Date.parse(window.endUtc);
  const now = Date.parse(nowUtc);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return `${label} must use UTC timestamps`;
  if (end <= start) return `${label} must end after it starts`;
  if (end <= now) return `${label} must end in the future`;
  if (end - start > MAX_GUARDRAIL_WINDOW_HOURS * 3_600_000) {
    return `${label} may last at most ${MAX_GUARDRAIL_WINDOW_HOURS} hours`;
  }
  if (start - now > MAX_GUARDRAIL_LEAD_DAYS * 86_400_000) {
    return `${label} may start at most ${MAX_GUARDRAIL_LEAD_DAYS} days ahead`;
  }
  return null;
}

const normalize = (w: { readonly startUtc: string; readonly endUtc: string }) => ({
  startUtc: new Date(Date.parse(w.startUtc)).toISOString(),
  endUtc: new Date(Date.parse(w.endUtc)).toISOString(),
});

/** Pure: applies only tightening changes. Unknown keys or loosening requests are rejected. */
export function applyConservativeIntentChange(params: {
  readonly current: WorkloadIntent;
  readonly change: Record<string, unknown>;
  readonly actorId: string;
  readonly nowUtc: string;
}): ConservativeIntentResult {
  const allowed = new Set(['addPlannedWorkWindow', 'addProtectedWindow', 'markProtected']);
  const keys = Object.keys(params.change);
  const reject = (reason: string): ConservativeIntentResult => ({ accepted: false, reason, intent: null, changes: [] });
  if (keys.length === 0) return reject('No guardrail change requested');
  const unknown = keys.filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    return reject(`Only conservative edits are allowed from the dashboard; use the reviewed bootstrap CLI for: ${unknown.join(', ')}`);
  }
  const change = params.change as ConservativeIntentChange;
  if ('markProtected' in params.change && params.change['markProtected'] !== true) {
    return reject('markProtected may only be set to true');
  }
  const changes: string[] = [];
  // A retried or double-clicked save carries a window within a minute of one already stored.
  // Ignore it instead of stacking duplicates; a real extension (later end) is still accepted.
  const isSameWindow = (a: { readonly startUtc: string; readonly endUtc: string }, b: { readonly startUtc: string; readonly endUtc: string }) =>
    Math.abs(Date.parse(a.startUtc) - Date.parse(b.startUtc)) <= 60_000 &&
    Math.abs(Date.parse(a.endUtc) - Date.parse(b.endUtc)) <= 60_000;
  let planned = [...params.current.plannedWorkWindows];
  let protectedWindows = [...params.current.protectedWindows];
  let protectionStatus = params.current.protectionStatus;

  if (change.addPlannedWorkWindow) {
    const err = validateWindow('Planned-work window', change.addPlannedWorkWindow, params.nowUtc);
    if (err) return reject(err);
    const w = normalize(change.addPlannedWorkWindow);
    if (planned.some((p) => isSameWindow(p, w))) {
      return reject('Already recorded: a matching planned-work window is in place (repeat submission ignored)');
    }
    planned = [...planned, w];
    changes.push(`planned-work window ${w.startUtc} to ${w.endUtc}`);
  }
  if (change.addProtectedWindow) {
    const err = validateWindow('Protected window', change.addProtectedWindow, params.nowUtc);
    if (err) return reject(err);
    const w = normalize(change.addProtectedWindow);
    if (protectedWindows.some((p) => isSameWindow(p, w))) {
      return reject('Already recorded: a matching protected window is in place (repeat submission ignored)');
    }
    protectedWindows = [...protectedWindows, w];
    changes.push(`protected window ${w.startUtc} to ${w.endUtc}`);
  }
  if (change.markProtected === true) {
    if (protectionStatus === 'guard-infrastructure') return reject('Guard infrastructure is already non-actionable');
    if (protectionStatus !== 'protected') {
      protectionStatus = 'protected';
      changes.push('workload marked protected');
    }
  }
  if (changes.length === 0) return reject('No effective change: workload is already protected');

  // Drop windows that have fully ended so the record does not grow without bound.
  const now = Date.parse(params.nowUtc);
  const live = (w: { readonly endUtc: string }) => Date.parse(w.endUtc) > now;
  const next = parseWorkloadIntent({
    ...params.current,
    intentRevision: params.current.intentRevision + 1,
    plannedWorkWindows: planned.filter(live),
    protectedWindows: protectedWindows.filter(live),
    protectionStatus,
    updatedBy: params.actorId,
    updatedAtUtc: new Date(now).toISOString(),
  });
  return { accepted: true, reason: 'Conservative guardrail recorded', intent: next, changes };
}

/** Reads the trusted intent, applies a conservative change, writes it, and verifies read-back. */
export async function writeConservativeIntentChange(params: {
  readonly store: Pick<DynamoDbResponseStore, 'getTrustedWorkloadIntent' | 'putTrustedWorkloadIntent'>;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly change: Record<string, unknown>;
  readonly actorId: string;
  readonly actorRoles: readonly string[];
  readonly nowUtc: string;
}): Promise<ConservativeIntentResult> {
  if (!params.actorRoles.includes(GUARDRAIL_EDITOR_ROLE)) {
    return { accepted: false, reason: `Requires ${GUARDRAIL_EDITOR_ROLE}`, intent: null, changes: [] };
  }
  const current = await params.store.getTrustedWorkloadIntent(params.accountAlias, params.region, params.resourceId);
  if (!current) {
    return { accepted: false, reason: 'Trusted workload intent is missing; run bootstrap first', intent: null, changes: [] };
  }
  const result = applyConservativeIntentChange({
    current,
    change: params.change,
    actorId: params.actorId,
    nowUtc: params.nowUtc,
  });
  if (!result.accepted || !result.intent) return result;
  await params.store.putTrustedWorkloadIntent(result.intent);
  const readBack = await params.store.getTrustedWorkloadIntent(params.accountAlias, params.region, params.resourceId);
  if (!readBack || readBack.intentRevision !== result.intent.intentRevision) {
    return { accepted: false, reason: 'Guardrail write could not be verified on read-back', intent: null, changes: [] };
  }
  return { ...result, intent: readBack };
}
