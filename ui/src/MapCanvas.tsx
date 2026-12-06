import { useEffect, useRef, useState } from 'react';
import maplibregl, { type LngLatBoundsLike } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { LayerHint } from './hints';
import { fmtValue } from './format';
import { Icon } from './icons';

export type Bbox = [number, number, number, number];

export interface LoadedResults {
  vectors: { key: string; data: GeoJSON.FeatureCollection }[];
  preview?: { href: string; bounds: [number, number][] };
  layerHints?: Record<string, LayerHint>;
}

export interface Overlays {
  point?: [number, number];
  radiusM?: number;
  bbox?: Bbox;
}

interface LayerInfo {
  key: string;
  ids: string[];
  label: string;
  visible: boolean;
  legend?: { color: string; label: string }[];
  gradient?: { colors: string[]; labels: string[] };
}

const BASEMAPS = {
  streets: { label: 'Streets' },
  terrain: { label: 'Terrain' },
} as const;
type Basemap = keyof typeof BASEMAPS;

const STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    streets: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19,
      attribution: '© OpenStreetMap contributors' },
    terrain: { type: 'raster', tiles: ['a', 'b', 'c'].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
      tileSize: 256, maxzoom: 17, attribution: 'Map data © OpenStreetMap contributors, SRTM · Style © OpenTopoMap (CC-BY-SA)' },
  },
  layers: [
    { id: 'streets', type: 'raster', source: 'streets' },
    { id: 'terrain', type: 'raster', source: 'terrain', layout: { visibility: 'none' } },
  ],
};

const DEFAULT_RAMP = ['#ffffcc', '#a1dab4', '#41b6c4', '#2c7fb8', '#253494'];
const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

function circle([lon, lat]: [number, number], r: number): GeoJSON.Feature {
  const coords: [number, number][] = [];
  for (let i = 0; i <= 96; i++) {
    const a = (i / 96) * 2 * Math.PI;
    coords.push([lon + (r * Math.cos(a)) / (111_320 * Math.cos((lat * Math.PI) / 180)), lat + (r * Math.sin(a)) / 111_320]);
  }
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [coords] } };
}

function rect([a, b, c, d]: Bbox): GeoJSON.Feature {
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[a, b], [c, b], [c, d], [a, d], [a, b]]] } };
}

const fc = (f?: GeoJSON.Feature): GeoJSON.FeatureCollection => (f ? { type: 'FeatureCollection', features: [f] } : EMPTY);

function quantileStops(values: number[], ramp: string[]): { value: number; color: string }[] {
  const sorted = [...values].sort((x, y) => x - y);
  if (!sorted.length) return [];
  const ps = ramp.map((_, i) => 0.05 + (0.9 * i) / Math.max(ramp.length - 1, 1));
  const stops: { value: number; color: string }[] = [];
  ps.forEach((p, i) => {
    const v = sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
    if (!stops.length || v > stops[stops.length - 1]!.value) stops.push({ value: v, color: ramp[i]! });
  });
  return stops;
}

export interface DatasetOverlay {
  key: string;
  imageUrl?: string;
  corners?: [number, number][];
  bounds?: Bbox;
  sample?: (lon: number, lat: number) => number | undefined;
}

export function MapCanvas({ results, overlays, pick, onPickPoint, onPickBbox, focus, dataset, viewRef }: {
  results: LoadedResults | null;
  overlays: Overlays;
  pick: 'point' | 'bbox' | null;
  onPickPoint?: (p: [number, number]) => void;
  onPickBbox?: (b: Bbox) => void;
  focus?: { key: string; bounds: Bbox };
  dataset?: DatasetOverlay | null;
  viewRef?: React.MutableRefObject<(() => Bbox) | null>;
}) {
  const [hover, setHover] = useState<{ lon: number; lat: number; z?: number } | null>(null);
  const [query, setQuery] = useState('');
  const [places, setPlaces] = useState<{ display_name: string; boundingbox: string[] }[] | null>(null);
  const sampler = useRef<DatasetOverlay['sample']>(undefined);
  sampler.current = dataset?.sample;
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const marker = useRef<maplibregl.Marker | null>(null);
  const [ready, setReady] = useState(false);
  const [basemap, setBasemap] = useState<Basemap>('streets');
  const [layers, setLayers] = useState<LayerInfo[]>([]);
  const [legendOpen, setLegendOpen] = useState(true);
  const resultBounds = useRef<maplibregl.LngLatBounds | null>(null);
  const corner = useRef<[number, number] | null>(null);
  const cb = useRef({ onPickPoint, onPickBbox, pick });
  cb.current = { onPickPoint, onPickBbox, pick };

  // map + overlay layers, created once
  useEffect(() => {
    const m = new maplibregl.Map({ container: el.current!, style: STYLE, center: [20, 44], zoom: 3.3, attributionControl: { compact: true } });
    m.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), 'top-right');
    m.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');
    m.on('load', () => {
      for (const id of ['ov-circle', 'ov-bbox', 'ov-draft']) m.addSource(id, { type: 'geojson', data: EMPTY });
      m.addLayer({ id: 'ov-circle-fill', type: 'fill', source: 'ov-circle', paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.06 } });
      m.addLayer({ id: 'ov-circle-line', type: 'line', source: 'ov-circle', paint: { 'line-color': '#2563eb', 'line-width': 1.5, 'line-dasharray': [3, 2] } });
      m.addLayer({ id: 'ov-bbox-fill', type: 'fill', source: 'ov-bbox', paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.06 } });
      m.addLayer({ id: 'ov-bbox-line', type: 'line', source: 'ov-bbox', paint: { 'line-color': '#2563eb', 'line-width': 2 } });
      m.addLayer({ id: 'ov-draft-line', type: 'line', source: 'ov-draft', paint: { 'line-color': '#f59e0b', 'line-width': 2, 'line-dasharray': [2, 2] } });
      m.addSource('ds-extent', { type: 'geojson', data: EMPTY });
      m.addLayer({ id: 'ds-extent-line', type: 'line', source: 'ds-extent', paint: { 'line-color': '#7c3aed', 'line-width': 1.5, 'line-dasharray': [4, 2] } }, 'ov-circle-fill');
      setReady(true);
    });
    m.on('mouseout', () => setHover(null));
    if (viewRef) {
      viewRef.current = () => {
        const b = m.getBounds();
        return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((x) => Number(x.toFixed(4))) as Bbox;
      };
    }
    m.on('click', (e) => {
      const { pick: mode, onPickPoint: pp, onPickBbox: pb } = cb.current;
      const p: [number, number] = [Number(e.lngLat.lng.toFixed(5)), Number(e.lngLat.lat.toFixed(5))];
      if (mode === 'point') pp?.(p);
      if (mode === 'bbox') {
        if (!corner.current) corner.current = p;
        else {
          const [a, b] = [corner.current, p];
          corner.current = null;
          (m.getSource('ov-draft') as maplibregl.GeoJSONSource).setData(EMPTY);
          pb?.([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])].map((x) => Number(x.toFixed(4))) as Bbox);
        }
      }
    });
    m.on('mousemove', (e) => {
      setHover({ lon: e.lngLat.lng, lat: e.lngLat.lat, z: sampler.current?.(e.lngLat.lng, e.lngLat.lat) });
      if (cb.current.pick !== 'bbox' || !corner.current) return;
      const [a, b] = [corner.current, [e.lngLat.lng, e.lngLat.lat] as [number, number]];
      (m.getSource('ov-draft') as maplibregl.GeoJSONSource | undefined)?.setData(
        fc(rect([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])])));
    });
    map.current = m;
    return () => m.remove();
  }, []);

  // cursor + escape while picking
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    m.getCanvas().style.cursor = pick ? 'crosshair' : '';
    if (pick !== 'bbox') corner.current = null;
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        corner.current = null;
        (m.getSource('ov-draft') as maplibregl.GeoJSONSource | undefined)?.setData(EMPTY);
      }
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [pick]);

  // basemap
  useEffect(() => {
    const m = map.current;
    if (!m || !ready) return;
    m.setLayoutProperty('streets', 'visibility', basemap === 'streets' ? 'visible' : 'none');
    m.setLayoutProperty('terrain', 'visibility', basemap === 'terrain' ? 'visible' : 'none');
  }, [basemap, ready]);

  // input overlays: draggable point marker, range circle, area rectangle
  useEffect(() => {
    const m = map.current;
    if (!m || !ready) return;
    if (overlays.point) {
      if (!marker.current) {
        marker.current = new maplibregl.Marker({ color: '#2563eb', draggable: true }).setLngLat(overlays.point).addTo(m);
        marker.current.on('dragend', () => {
          const ll = marker.current!.getLngLat();
          cb.current.onPickPoint?.([Number(ll.lng.toFixed(5)), Number(ll.lat.toFixed(5))]);
        });
      } else marker.current.setLngLat(overlays.point);
    } else if (marker.current) {
      marker.current.remove();
      marker.current = null;
    }
    (m.getSource('ov-circle') as maplibregl.GeoJSONSource).setData(
      fc(overlays.point && overlays.radiusM ? circle(overlays.point, overlays.radiusM) : undefined));
    (m.getSource('ov-bbox') as maplibregl.GeoJSONSource).setData(fc(overlays.bbox ? rect(overlays.bbox) : undefined));
  }, [overlays.point?.[0], overlays.point?.[1], overlays.radiusM, overlays.bbox?.join(','), ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // dataset preview: shaded relief image + extent outline, below results and inputs
  useEffect(() => {
    const m = map.current;
    if (!m || !ready) return;
    if (m.getLayer('ds-preview')) m.removeLayer('ds-preview');
    if (m.getSource('ds-preview')) m.removeSource('ds-preview');
    (m.getSource('ds-extent') as maplibregl.GeoJSONSource).setData(fc(dataset?.bounds ? rect(dataset.bounds) : undefined));
    if (dataset?.imageUrl && dataset.corners) {
      m.addSource('ds-preview', { type: 'image', url: dataset.imageUrl,
        coordinates: dataset.corners as [[number, number], [number, number], [number, number], [number, number]] });
      m.addLayer({ id: 'ds-preview', type: 'raster', source: 'ds-preview', paint: { 'raster-opacity': 0.75, 'raster-fade-duration': 0 } }, 'ds-extent-line');
    }
  }, [dataset?.key, dataset?.imageUrl, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(query)}`);
      setPlaces(r.ok ? await r.json() : []);
    } catch {
      setPlaces([]);
    }
  };
  const goTo = (p: { boundingbox: string[] }) => {
    const [s, n, w, e] = p.boundingbox.map(Number);
    map.current?.fitBounds([[w!, s!], [e!, n!]], { padding: { top: 60, bottom: 60, left: 480, right: 60 }, maxZoom: 13 });
    setPlaces(null);
  };

  // focus requests (opening an analysis)
  useEffect(() => {
    if (!ready || !focus) return;
    map.current?.fitBounds([[focus.bounds[0], focus.bounds[1]], [focus.bounds[2], focus.bounds[3]]], { padding: { top: 60, bottom: 60, left: 480, right: 60 }, duration: 700, maxZoom: 12 });
  }, [focus?.key, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // result layers
  useEffect(() => {
    const m = map.current;
    if (!m || !ready) return;
    for (const l of layers) for (const id of l.ids) if (m.getLayer(id)) m.removeLayer(id);
    for (const l of layers) {
      const src = l.ids[0]!.replace(/-(fill|line|circle)$/, '');
      if (m.getSource(src)) m.removeSource(src);
    }
    if (!results) {
      setLayers([]);
      resultBounds.current = null;
      return;
    }
    const hints = results.layerHints ?? {};
    const added: LayerInfo[] = [];
    const bounds = new maplibregl.LngLatBounds();
    const before = m.getLayer('ov-circle-fill') ? 'ov-circle-fill' : undefined;

    if (results.preview) {
      const id = 'result-preview';
      const h = hints.preview ?? {};
      m.addSource(id, { type: 'image', url: results.preview.href,
        coordinates: results.preview.bounds as [[number, number], [number, number], [number, number], [number, number]] });
      m.addLayer({ id, type: 'raster', source: id, paint: { 'raster-opacity': 0.85, 'raster-fade-duration': 0 } }, before);
      added.push({ key: 'preview', ids: [id], label: h.label ?? 'Result', visible: true, legend: h.legend, gradient: h.gradient });
      results.preview.bounds.forEach((c) => bounds.extend(c as [number, number]));
    }

    for (const v of results.vectors) {
      const h = hints[v.key] ?? {};
      const src = `result-${v.key}`;
      m.addSource(src, { type: 'geojson', data: v.data });
      let legend: { color: string; label: string }[] | undefined;
      if (h.style === 'outline') {
        const color = h.color ?? '#b91c1c';
        m.addLayer({ id: `${src}-fill`, type: 'fill', source: src, filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': color, 'fill-opacity': 0.12 } }, before);
        m.addLayer({ id: `${src}-line`, type: 'line', source: src, paint: { 'line-color': color, 'line-width': 1.6 } }, before);
        m.addLayer({ id: `${src}-circle`, type: 'circle', source: src, filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-color': color, 'circle-radius': 4 } }, before);
        legend = [{ color, label: `${v.data.features.length.toLocaleString()} areas` }];
      } else {
        const prop = h.property ?? 'value';
        const stops = quantileStops(v.data.features.map((f) => Number(f.properties?.[prop])).filter(Number.isFinite), h.ramp ?? DEFAULT_RAMP);
        const color: maplibregl.DataDrivenPropertyValueSpecification<string> = stops.length >= 2
          ? (['interpolate', ['linear'], ['to-number', ['get', prop]], ...stops.flatMap((s) => [s.value, s.color])] as maplibregl.DataDrivenPropertyValueSpecification<string>)
          : (h.ramp?.[2] ?? '#2c7fb8');
        m.addLayer({ id: `${src}-fill`, type: 'fill', source: src, filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': color, 'fill-opacity': 0.72 } }, before);
        m.addLayer({ id: `${src}-line`, type: 'line', source: src, paint: { 'line-color': '#0f172a', 'line-width': 0.25, 'line-opacity': 0.35 } }, before);
        m.addLayer({ id: `${src}-circle`, type: 'circle', source: src, filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-color': color, 'circle-radius': 4 } }, before);
        legend = stops.map((s) => ({ color: s.color, label: `≥ ${fmtValue(s.value)}` }));
      }
      added.push({ key: v.key, ids: [`${src}-fill`, `${src}-line`, `${src}-circle`], label: h.label ?? v.key, visible: true, legend });
      const walk = (c: unknown): void => {
        if (Array.isArray(c) && typeof c[0] === 'number') bounds.extend([c[0] as number, c[1] as number]);
        else if (Array.isArray(c)) c.forEach(walk);
      };
      for (const f of v.data.features) if (f.geometry && 'coordinates' in f.geometry) walk(f.geometry.coordinates);
    }

    setLayers(added);
    setLegendOpen(true);
    resultBounds.current = bounds.isEmpty() ? null : bounds;
    if (resultBounds.current) m.fitBounds(resultBounds.current as LngLatBoundsLike, { padding: { top: 60, bottom: 60, left: 480, right: 60 }, duration: 800 });
  }, [results, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (key: string) =>
    setLayers((ls) => ls.map((l) => {
      if (l.key !== key) return l;
      const visible = !l.visible;
      for (const id of l.ids) if (map.current?.getLayer(id)) map.current.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      return { ...l, visible };
    }));

  return (
    <div className="map-wrap">
      <div ref={el} className="map" data-testid="map" data-layers={layers.flatMap((l) => l.ids).join(',')} />
      <form className="place-search" onSubmit={search}>
        <input value={query} onChange={(e) => { setQuery(e.target.value); setPlaces(null); }} placeholder="Search a place…" aria-label="Search a place" />
        {places && (
          <ul>
            {places.length === 0 && <li className="muted">No places found</li>}
            {places.map((p) => <li key={p.display_name}><button type="button" onClick={() => goTo(p)}>{p.display_name}</button></li>)}
          </ul>
        )}
      </form>
      {hover && (
        <div className="cursor-readout">
          {hover.lat.toFixed(5)}, {hover.lon.toFixed(5)}{hover.z !== undefined ? ` · ${Math.round(hover.z)} m` : ''}
        </div>
      )}
      <div className="basemap-switch" role="radiogroup" aria-label="Basemap">
        {(Object.keys(BASEMAPS) as Basemap[]).map((b) => (
          <button key={b} role="radio" aria-checked={basemap === b} className={basemap === b ? 'active' : ''} onClick={() => setBasemap(b)}>
            {BASEMAPS[b].label}
          </button>
        ))}
      </div>
      {pick && (
        <div className="pick-hint">
          <Icon name={pick === 'point' ? 'pin' : 'square'} size={16} />
          {pick === 'point' ? 'Click the map to place the observation point' : 'Click two opposite corners · Esc to cancel'}
        </div>
      )}
      {layers.length > 0 && (
        <div className={`legend-card ${legendOpen ? '' : 'collapsed'}`}>
          <button className="legend-head" onClick={() => setLegendOpen((o) => !o)}>
            <Icon name="layers" size={16} /> Layers
          </button>
          {legendOpen && (
            <>
              {layers.map((l) => (
                <div key={l.key} className="legend-layer">
                  <label><input type="checkbox" checked={l.visible} onChange={() => toggle(l.key)} /> {l.label}</label>
                  {l.visible && l.legend && (
                    <ul className="legend-items">
                      {l.legend.map((i) => <li key={i.label}><i style={{ background: i.color }} />{i.label}</li>)}
                    </ul>
                  )}
                  {l.visible && l.gradient && (
                    <div className="legend-gradient">
                      <span style={{ background: `linear-gradient(90deg, ${l.gradient.colors.join(',')})` }} />
                      <div>{l.gradient.labels.map((t) => <small key={t}>{t}</small>)}</div>
                    </div>
                  )}
                </div>
              ))}
              <button className="text-btn" onClick={() => resultBounds.current && map.current?.fitBounds(resultBounds.current as LngLatBoundsLike, { padding: { top: 60, bottom: 60, left: 480, right: 60 } })}>
                Zoom to results
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
