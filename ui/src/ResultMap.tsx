import { useEffect, useRef, useState } from 'react';
import maplibregl, { type LngLatBoundsLike } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';

export interface LoadedResults {
  vectors: { key: string; data: GeoJSON.FeatureCollection }[];
  preview?: { href: string; bounds: [number, number][] };
}

const BASEMAP: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '© OpenStreetMap contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

/** Generic result renderer: GeoJSON outputs as layers (choropleth on `value`), preview + bounds as overlay. */
export function ResultMap({ results }: { results: LoadedResults | null }) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const [ready, setReady] = useState(false);
  const [layerIds, setLayerIds] = useState<string[]>([]);

  useEffect(() => {
    const m = new maplibregl.Map({ container: el.current!, style: BASEMAP, center: [20, 45], zoom: 3.2 });
    m.addControl(new maplibregl.NavigationControl(), 'top-right');
    m.on('load', () => setReady(true));
    map.current = m;
    return () => m.remove();
  }, []);

  useEffect(() => {
    const m = map.current;
    if (!m || !ready) return;
    for (const id of layerIds) if (m.getLayer(id)) m.removeLayer(id);
    for (const id of layerIds) if (m.getSource(id.replace(/-(fill|line|circle)$/, ''))) m.removeSource(id.replace(/-(fill|line|circle)$/, ''));
    if (!results) return setLayerIds([]);

    const added: string[] = [];
    const bounds = new maplibregl.LngLatBounds();

    if (results.preview) {
      const id = 'result-preview';
      m.addSource(id, { type: 'image', url: results.preview.href, coordinates: results.preview.bounds as [[number, number], [number, number], [number, number], [number, number]] });
      m.addLayer({ id, type: 'raster', source: id, paint: { 'raster-opacity': 0.85 } });
      added.push(id);
      results.preview.bounds.forEach((c) => bounds.extend(c as [number, number]));
    }

    for (const v of results.vectors) {
      const src = `result-${v.key}`;
      const vals = v.data.features.map((f) => Number(f.properties?.value)).filter((x) => Number.isFinite(x));
      // Quantile stops: AIS-like counts are heavy-tailed, a linear ramp would paint almost everything one colour.
      const sorted = [...vals].sort((a, b) => a - b);
      const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
      const ramp = ['#ffffcc', '#a1dab4', '#41b6c4', '#2c7fb8', '#253494'];
      const stops: (number | string)[] = [];
      [0.05, 0.25, 0.5, 0.75, 0.95].forEach((p, i) => {
        const s = sorted.length ? q(p) : 0;
        if (stops.length === 0 || s > (stops[stops.length - 2] as number)) stops.push(s, ramp[i]);
      });
      const color: maplibregl.DataDrivenPropertyValueSpecification<string> = stops.length >= 4
        ? ['interpolate', ['linear'], ['to-number', ['get', 'value']], ...stops] as maplibregl.DataDrivenPropertyValueSpecification<string>
        : '#2c7fb8';
      m.addSource(src, { type: 'geojson', data: v.data });
      m.addLayer({ id: `${src}-fill`, type: 'fill', source: src, filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': color, 'fill-opacity': 0.6 } });
      m.addLayer({ id: `${src}-line`, type: 'line', source: src, paint: { 'line-color': '#333', 'line-width': 0.3 } });
      m.addLayer({ id: `${src}-circle`, type: 'circle', source: src, filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-color': color, 'circle-radius': 4 } });
      added.push(`${src}-fill`, `${src}-line`, `${src}-circle`);
      for (const f of v.data.features) extend(bounds, f.geometry);
    }

    setLayerIds(added);
    if (!bounds.isEmpty()) m.fitBounds(bounds as LngLatBoundsLike, { padding: 40, duration: 800 });
  }, [results, ready]);

  return <div ref={el} className="map" data-testid="map" data-layers={layerIds.join(',')} />;
}

function extend(b: maplibregl.LngLatBounds, g: GeoJSON.Geometry | null): void {
  if (!g) return;
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && typeof c[0] === 'number') b.extend([c[0] as number, c[1] as number]);
    else if (Array.isArray(c)) c.forEach(walk);
  };
  if (g.type === 'GeometryCollection') g.geometries.forEach((x) => extend(b, x));
  else walk((g as { coordinates: unknown }).coordinates);
}
