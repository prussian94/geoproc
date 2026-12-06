// Browser-side dataset previews from short-lived read URLs, with HTTP range requests only:
// - DEM (GeoTIFF/COG): reads the smallest useful overview -> shaded-relief image, extent, elevation range.
// - GeoParquet: reads only the footer -> rows, bbox ("geo" metadata) and the time span (column statistics).
import { fromUrl } from 'geotiff';
import { asyncBufferFromUrl, parquetMetadataAsync } from 'hyparquet';
import type { Bbox } from './MapCanvas';

export interface DemPreview {
  kind: 'dem';
  bounds?: Bbox; // WGS 84; undefined when the CRS is not supported for preview
  crs: string;
  width: number;
  height: number;
  resolution: string;
  min: number;
  max: number;
  imageUrl?: string; // PNG data URL of the shaded relief
  corners?: [number, number][];
  sample: (lon: number, lat: number) => number | undefined;
}

export interface ParquetPreview {
  kind: 'geoparquet';
  rows: number;
  bounds?: Bbox;
  timeMin?: string; // ISO, UTC, no zone suffix
  timeMax?: string;
  columns: string[];
}

export type DatasetPreview = DemPreview | ParquetPreview;

const TINT: [number, [number, number, number]][] = [
  [0, [70, 130, 90]], [0.25, [140, 180, 100]], [0.5, [225, 210, 140]], [0.75, [170, 120, 80]], [1, [245, 245, 245]],
];

function tint(t: number): [number, number, number] {
  for (let i = 1; i < TINT.length; i++) {
    const [t1, c1] = TINT[i]!;
    const [t0, c0] = TINT[i - 1]!;
    if (t <= t1) {
      const f = (t - t0) / (t1 - t0);
      return [0, 1, 2].map((k) => c0[k]! + f * (c1[k]! - c0[k]!)) as [number, number, number];
    }
  }
  return TINT[TINT.length - 1]![1];
}

export async function previewDem(url: string): Promise<DemPreview> {
  const tiff = await fromUrl(url);
  const main = await tiff.getImage(0);
  const count = await tiff.getImageCount();
  // Smallest overview that is still >= 300 px wide (Copernicus 3600 px tiles -> the 450 px overview).
  let img = main;
  for (let i = count - 1; i >= 0; i--) {
    const cand = await tiff.getImage(i);
    if (cand.getWidth() >= 300 || i === 0) {
      img = cand;
      break;
    }
  }
  const keys = main.getGeoKeys() ?? {};
  const epsg = (keys.ProjectedCSTypeGeoKey as number | undefined) ?? (keys.GeographicTypeGeoKey as number | undefined);
  const crs = epsg ? `EPSG:${epsg}` : 'unknown';
  const [x0, y0, x1, y1] = main.getBoundingBox();
  const nodata = main.getGDALNoData();
  const w = img.getWidth();
  const h = img.getHeight();
  const data = (await img.readRasters({ samples: [0], interleave: true })) as unknown as ArrayLike<number>;

  let min = Infinity;
  let max = -Infinity;
  const valid = (v: number) => Number.isFinite(v) && v !== nodata && v > -1e4;
  for (let i = 0; i < data.length; i++) {
    const v = data[i]!;
    if (valid(v)) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }

  let bounds: Bbox | undefined;
  if (epsg === 4326) bounds = [x0!, y0!, x1!, y1!];
  else if (epsg === 3857) {
    const toLon = (x: number) => (x / 6378137) * (180 / Math.PI);
    const toLat = (y: number) => (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * (180 / Math.PI);
    bounds = [toLon(x0!), toLat(y0!), toLon(x1!), toLat(y1!)];
  }

  const [rx] = main.getResolution();
  const resolution = epsg === 4326 ? `${(Math.abs(rx!) * 3600).toFixed(1)}″ (~${Math.round(Math.abs(rx!) * 111_320)} m)` : `${Math.abs(rx!).toFixed(1)} m`;

  let imageUrl: string | undefined;
  if (bounds) {
    // Shaded relief: hypsometric tint x hillshade (sun from NW, 45°).
    const midLat = ((bounds[1] + bounds[3]) / 2) * (Math.PI / 180);
    const dx = ((bounds[2] - bounds[0]) / w) * 111_320 * Math.cos(midLat);
    const dy = ((bounds[3] - bounds[1]) / h) * 111_320;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    const out = ctx.createImageData(w, h);
    const az = (315 * Math.PI) / 180;
    const alt = (45 * Math.PI) / 180;
    const at = (c: number, r: number) => data[Math.min(h - 1, Math.max(0, r)) * w + Math.min(w - 1, Math.max(0, c))]!;
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const v = at(c, r);
        const o = (r * w + c) * 4;
        if (!valid(v)) continue; // transparent
        const gx = (at(c + 1, r) - at(c - 1, r)) / (2 * dx);
        const gy = (at(c, r + 1) - at(c, r - 1)) / (2 * dy);
        const slope = Math.atan(Math.hypot(gx, gy));
        const aspect = Math.atan2(gy, -gx);
        const hs = Math.max(0, Math.cos(alt) * Math.cos(slope) + Math.sin(alt) * Math.sin(slope) * Math.cos(az - aspect));
        const [cr, cg, cb] = v <= 0 ? [150, 190, 220] : tint((v - Math.max(min, 0)) / Math.max(max - Math.max(min, 0), 1));
        const k = 0.45 + 0.55 * hs;
        out.data[o] = cr * k;
        out.data[o + 1] = cg * k;
        out.data[o + 2] = cb * k;
        out.data[o + 3] = 215;
      }
    }
    ctx.putImageData(out, 0, 0);
    imageUrl = canvas.toDataURL('image/png');
  }

  const sample = (lon: number, lat: number) => {
    if (!bounds) return undefined;
    const c = Math.floor(((lon - bounds[0]) / (bounds[2] - bounds[0])) * w);
    const r = Math.floor(((bounds[3] - lat) / (bounds[3] - bounds[1])) * h);
    if (c < 0 || r < 0 || c >= w || r >= h) return undefined;
    const v = data[r * w + c]!;
    return valid(v) ? v : undefined;
  };

  return {
    kind: 'dem', bounds, crs, width: main.getWidth(), height: main.getHeight(), resolution, min, max, imageUrl,
    corners: bounds ? [[bounds[0], bounds[3]], [bounds[2], bounds[3]], [bounds[2], bounds[1]], [bounds[0], bounds[1]]] : undefined,
    sample,
  };
}

function toIsoNoZone(v: unknown): string | undefined {
  let d: Date | undefined;
  if (v instanceof Date) d = v;
  else if (typeof v === 'bigint') d = new Date(Number(v / 1000n)); // TIMESTAMP(MICROS)
  else if (typeof v === 'number') d = new Date(v > 1e14 ? v / 1000 : v);
  else if (typeof v === 'string') d = new Date(v);
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 19) : undefined;
}

export async function previewParquet(url: string, size: number, timeColumn?: string): Promise<ParquetPreview> {
  const file = await asyncBufferFromUrl({ url, byteLength: size });
  const meta = await parquetMetadataAsync(file);
  const geo = meta.key_value_metadata?.find((kv) => kv.key === 'geo')?.value;
  let bounds: Bbox | undefined;
  if (geo) {
    try {
      const g = JSON.parse(geo) as { primary_column?: string; columns?: Record<string, { bbox?: number[] }> };
      const b = g.columns?.[g.primary_column ?? 'geometry']?.bbox;
      if (b && b.length >= 4) bounds = [b[0]!, b[1]!, b[2]!, b[3]!];
    } catch {
      /* invalid geo metadata: no bounds */
    }
  }
  let tMin: string | undefined;
  let tMax: string | undefined;
  if (timeColumn) {
    for (const rg of meta.row_groups) {
      const col = rg.columns.find((c) => c.meta_data?.path_in_schema.join('.') === timeColumn);
      const st = col?.meta_data?.statistics;
      const lo = toIsoNoZone(st?.min_value);
      const hi = toIsoNoZone(st?.max_value);
      if (lo && (!tMin || lo < tMin)) tMin = lo;
      if (hi && (!tMax || hi > tMax)) tMax = hi;
    }
  }
  const columns = meta.schema.slice(1).map((s) => s.name);
  return { kind: 'geoparquet', rows: Number(meta.num_rows), bounds, timeMin: tMin, timeMax: tMax, columns };
}
