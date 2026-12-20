export function formatHumanUtc(iso: string | null | undefined, includeDate = true): string {
  if (!iso) return 'Unknown';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const d = new Date(ms);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mon = months[d.getUTCMonth()];
  const day = d.getUTCDate();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const year = d.getUTCFullYear();
  if (!includeDate) {
    return `${hh}:${mm} UTC`;
  }
  const nowYear = new Date().getUTCFullYear();
  if (year !== nowYear) {
    return `${mon} ${day}, ${year} · ${hh}:${mm} UTC`;
  }
  return `${mon} ${day}, ${hh}:${mm} UTC`;
}

export function formatDurationBetween(startIso: string | null | undefined, endIso: string | null | undefined): string {
  if (!startIso || !endIso) return '—';
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return '—';
  const diffHours = Math.max(0, (endMs - startMs) / 3_600_000);
  if (diffHours < 48) {
    return `${diffHours.toFixed(1)} hrs`;
  }
  const days = diffHours / 24;
  return `${days.toFixed(0)} days`;
}

export function formatResourceHeadline(resourceId: string | null | undefined): string {
  if (!resourceId) return 'No Active Incident';
  const stripped = resourceId.replace(/^lambda:/, '').replace(/^winter-fest-/, '');
  return stripped
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function formatEvidenceSignalLabel(kind: string): string {
  switch (kind) {
    case 'lambda-usage':
      return 'Lambda Usage';
    case 'lambda-config':
      return 'Lambda Config';
    case 'queue-health':
      return 'SQS Queue';
    case 'workload-intent':
      return 'Workload Intent';
    case 'pricing-catalog':
      return 'Price Catalog';
    case 'collector-sweep':
      return 'Collector Sweep';
    case 'ec2-lifecycle':
      return 'EC2 Lifecycle';
    case 'ec2-inventory':
      return 'EC2 Inventory';
    case 'ec2-activity':
      return 'EC2 Activity';
    default:
      return kind;
  }
}

export function formatEvidenceValue(measuredValue: string, unit: string): string {
  const num = Number(measuredValue);
  if (!Number.isNaN(num) && Number.isFinite(num) && /^\d+(\.\d+)?$/.test(measuredValue.trim())) {
    const formatted = num >= 1000 ? num.toLocaleString('en-US') : measuredValue;
    return `${formatted} ${unit}`;
  }
  if (unit === 'requests+USD' || unit === 'status' || unit === 'policy' || unit === 'version') {
    return measuredValue;
  }
  return `${measuredValue} ${unit}`;
}

export function truncateDigest(digest: string | undefined): string {
  if (!digest) return '—';
  if (digest.length <= 16) return digest;
  return `${digest.slice(0, 8)}…${digest.slice(-6)}`;
}

/** "205.189586628479" -> "205.19×". Unknown or non-numeric input -> "—". */
export function formatMultiplier(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  const n = Number(raw);
  if (!Number.isFinite(n)) return '—';
  return `${n.toFixed(2)}×`;
}

/** Compact token counts: 950, 12.4k, 1.2M. */
export function formatTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Bedrock $/hr with sub-cent precision kept visible. */
export function formatBedrockRate(usd: number | null | undefined): string {
  if (usd === null || usd === undefined) return 'unpriced';
  const s = formatUsdAmount(usd);
  return s === null ? '—' : `$${s}/hr`;
}

/**
 * Keeps sub-cent amounts visible instead of rounding them to "$0.00": prefers the exact value,
 * shows 4 decimals below one cent and "<0.0001" for anything smaller but non-zero.
 */
export function formatUsdAmount(
  money: { readonly exactUsd?: string; readonly displayUsd?: string } | string | number | null | undefined,
): string | null {
  if (money === null || money === undefined) return null;
  const raw = typeof money === 'object' ? (money.exactUsd ?? money.displayUsd) : money;
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const abs = Math.abs(n);
  if (abs === 0) return '0.00';
  if (abs < 0.0001) return n < 0 ? '-<0.0001' : '<0.0001';
  if (abs < 0.01) return n.toFixed(4);
  return n.toFixed(2);
}

/** Never renders a full Cognito subject: "a4785458-…-9c1e" -> "operator ••••9c1e". */
export function maskActorId(actorId: string | null | undefined): string {
  if (!actorId) return 'operator';
  if (actorId.includes('@')) {
    const [local, domain] = actorId.split('@');
    return `${(local ?? '').slice(0, 2)}•••@${domain ?? ''}`;
  }
  if (/^(policy|system|standing)[:-]/i.test(actorId)) return actorId;
  return `operator ••••${actorId.slice(-4)}`;
}

/** A natural incident title from the real resource: "orders-worker: invocation spike, 205.19× baseline". */
export function formatIncidentTitle(
  resourceId: string | null | undefined,
  requestMultiplier?: string | number | null,
): string {
  if (!resourceId) return 'No active cost incident';
  const name = resourceId.replace(/^lambda:/, '');
  const mult = formatMultiplier(requestMultiplier ?? null);
  return mult === '—' ? `${name}: invocation spike` : `${name}: invocation spike, ${mult} baseline`;
}

export type IncidentBucket = 'active' | 'acted' | 'declined' | 'expired' | 'info';

export const INCIDENT_BUCKET_LABELS: Record<IncidentBucket, string> = {
  active: 'Active',
  acted: 'Acted on',
  declined: 'Declined',
  expired: 'Expired',
  info: 'No action needed',
};
