// geoproc:UiHints — declared by package authors in their CWL hints and served in the OGC description under
// x-geoproc.ui. The UI renders every hinted process with the same generic code (P2: no per-process UI code).
import type { ProcessDescription } from './api';

export interface Option { value: string | number; label: string }

export interface InputHint {
  widget?: 'slider' | 'select' | 'dataset' | 'map-bbox' | 'date-interval' | 'text' | 'number';
  label?: string;
  help?: string;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  display?: { unit?: string; factor?: number; decimals?: number };
  options?: Option[];
  accept?: string[];
  sampleLabel?: string;
  mapCircle?: string; // composite id of a map-point this radius is drawn around
  maxSpanKm?: number;
  preview?: 'dem' | 'geoparquet'; // dataset widget: browser-side preview of the chosen file
  contains?: string; // dataset must contain this map-point composite (moved inside on selection)
  timeColumn?: string; // geoparquet: column whose min/max give the data's time span
  fills?: string; // geoparquet: time-range composite set to the data's time span on selection
}

export interface SceneCheck {
  stacSearch: string;
  collection: string;
  bbox: string;
  periods: string[];
  maxCloudCover?: string;
}

export interface CompositeHint {
  widget: 'map-point' | 'time-range';
  label?: string;
  help?: string;
  lon?: string;
  lat?: string;
  start?: string;
  end?: string;
  valueFormat?: 'iso-no-zone' | 'iso';
}

export interface Headline { key: string; label: string; unit?: string; decimals?: number; format?: 'percent'; signed?: boolean }

export interface LayerHint {
  label?: string;
  style?: 'choropleth' | 'outline';
  property?: string;
  ramp?: string[];
  color?: string;
  legend?: { color: string; label: string }[];
  gradient?: { colors: string[]; labels: string[] };
}

export interface UiHints {
  product: { name: string; category?: string; icon?: string; order?: number; summary?: string };
  sceneCheck?: SceneCheck;
  composites?: Record<string, CompositeHint>;
  inputs?: Record<string, InputHint>;
  groups?: { title: string; inputs: string[]; advanced?: boolean }[];
  results?: { headline?: Headline[]; layers?: Record<string, LayerHint>; downloads?: Record<string, string> };
}

export type Analysis = ProcessDescription & { ui: UiHints };

export const uiOf = (d: ProcessDescription): UiHints | undefined =>
  (d['x-geoproc'] as { ui?: UiHints } | undefined)?.ui;

/** Groups to render; inputs the author did not group are appended to an "Other settings" group. */
export function groupsOf(a: Analysis): { title: string; inputs: string[]; advanced?: boolean }[] {
  const groups = a.ui.groups ?? [];
  const covered = new Set(groups.flatMap((g) => g.inputs));
  for (const c of Object.values(a.ui.composites ?? {})) for (const k of [c.lon, c.lat, c.start, c.end]) if (k) covered.add(k);
  const rest = Object.keys(a.inputs).filter((k) => !covered.has(k));
  return rest.length ? [...groups, { title: 'Other settings', inputs: rest, advanced: true }] : groups;
}

export function fmtHeadline(h: Headline, v: unknown): string {
  if (typeof v !== 'number') return v === undefined || v === null ? '—' : String(v);
  const n = h.format === 'percent' ? v * 100 : v;
  const s = n.toLocaleString(undefined, { minimumFractionDigits: h.decimals ?? 0, maximumFractionDigits: h.decimals ?? 2 });
  return `${h.signed && n > 0 ? '+' : ''}${s}${h.format === 'percent' ? ' %' : ''}`;
}
