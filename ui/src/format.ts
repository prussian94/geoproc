import type { StatusInfo } from './api';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function seconds(a?: string, b?: string): number | undefined {
  return a && b ? (Date.parse(b) - Date.parse(a)) / 1000 : undefined;
}

export function fmtSeconds(s?: number): string {
  if (s === undefined || !Number.isFinite(s)) return '—';
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${Math.round(s - m * 60)} s`;
}

export function fmtBytes(n: number): string {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

export function fmtWhen(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function fmtValue(v: unknown): string {
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 4 });
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (Array.isArray(v)) return v.map(fmtValue).join(', ');
  return String(v);
}

/** camelCase / snake_case key -> "Camel case" label. */
export function humanize(key: string): string {
  const s = key.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export const isActive = (j: Pick<StatusInfo, 'status'>) => j.status === 'accepted' || j.status === 'running';

/** Phase durations from the platform's lifecycle timestamps (QA6 / Eq. 3.1). */
export function phases(job: StatusInfo): { label: string; s?: number }[] {
  const t = job.timestamps ?? {};
  return [
    { label: 'Queued', s: seconds(t.tSubmit, t.tDequeue) },
    { label: 'Provisioning', s: seconds(t.tTaskStart, t.tProcStart) },
    { label: 'Processing', s: seconds(t.tProcStart, t.tProcEnd) },
    { label: 'Total', s: seconds(t.tSubmit, t.tPersist) },
  ];
}
