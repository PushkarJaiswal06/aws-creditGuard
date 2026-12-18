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
