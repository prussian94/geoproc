import { useRef, type ReactNode } from 'react';
import type { InputDescription, Upload } from './api';
import { fmtBytes } from './format';
import { groupsOf, type Analysis, type CompositeHint, type InputHint } from './hints';
import { Icon } from './icons';
import type { Bbox } from './MapCanvas';
import type { DatasetPreview } from './previews';

export type Values = Record<string, unknown>;
export interface PreviewState { href: string; status: 'loading' | 'ready' | 'error'; preview?: DatasetPreview; error?: string }
export interface Issue { level: 'error' | 'warn'; text: string; fix?: { label: string; apply: () => void } }

const num = (v: unknown) => (typeof v === 'number' ? v : Number(v));

/** Parses "minLon,minLat,maxLon,maxLat". */
export function parseBbox(v: unknown): Bbox | undefined {
  const p = String(v ?? '').split(',').map(Number);
  return p.length === 4 && p.every(Number.isFinite) ? (p as Bbox) : undefined;
}

export function bboxKm(b: Bbox): { w: number; h: number } {
  const k = 111.32;
  return { w: (b[2] - b[0]) * k * Math.cos((((b[1] + b[3]) / 2) * Math.PI) / 180), h: (b[3] - b[1]) * k };
}

/** "2023-07-01T00:00:00Z/2023-07-31T23:59:59Z" <-> ["2023-07-01", "2023-07-31"]. */
const intervalToDates = (v: unknown) => String(v ?? '').split('/').map((s) => s.slice(0, 10)) as [string, string];
const datesToInterval = (a: string, b: string) => `${a}T00:00:00Z/${b}T23:59:59Z`;

export function AnalysisForm(props: {
  analysis: Analysis;
  values: Values;
  setValue: (k: string, v: unknown) => void;
  uploads: Upload[];
  onUpload: (file: File, inputId: string) => void;
  uploading: { name: string; f: number } | null;
  previews: Record<string, PreviewState>;
  pick: 'point' | 'bbox' | null;
  setPick: (p: 'point' | 'bbox' | null) => void;
  useMapView: () => Bbox | undefined;
  sceneCounts: Record<string, number | 'loading' | 'error'> | null;
  issues: Issue[];
  busy: boolean;
  onRun: () => void;
  onReset: () => void;
}) {
  const { analysis: a } = props;
  const hints = a.ui.inputs ?? {};
  const composites = a.ui.composites ?? {};

  const field = (id: string): ReactNode => {
    if (composites[id]) return <Composite key={id} id={id} c={composites[id]!} {...props} />;
    const d = a.inputs[id];
    if (!d) return null;
    return <Input key={id} id={id} d={d} h={hints[id] ?? {}} {...props} />;
  };

  const blocking = props.issues.some((i) => i.level === 'error');
  return (
    <form className="analysis-form" data-testid="process-form" data-process-id={a.id}
      onSubmit={(e) => { e.preventDefault(); if (!blocking) props.onRun(); }}>
      <div className="form-scroll">
        {groupsOf(a).map((g) => {
          const body = <div className="group-body">{g.inputs.map(field)}</div>;
          return g.advanced ? (
            <details key={g.title} className="group advanced">
              <summary>{g.title}</summary>
              {body}
            </details>
          ) : (
            <section key={g.title} className="group">
              <h3>{g.title}</h3>
              {body}
            </section>
          );
        })}
        {props.sceneCounts && a.ui.sceneCheck && (
          <section className="group">
            <h3>Imagery available</h3>
            <ul className="scene-counts">
              {a.ui.sceneCheck.periods.map((p) => {
                const c = props.sceneCounts![p];
                const label = hints[p]?.label ?? a.inputs[p]?.title ?? p;
                return (
                  <li key={p} className={typeof c === 'number' ? (c === 0 ? 'bad' : 'ok') : ''}>
                    <span>{label}</span>
                    <strong>{c === 'loading' ? 'checking…' : c === 'error' ? 'check unavailable' : `${c} Sentinel-2 scenes`}</strong>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
      <div className="form-footer">
        {props.issues.length > 0 && (
          <ul className="issues">
            {props.issues.map((i) => (
              <li key={i.text} className={i.level}>
                <Icon name={i.level === 'error' ? 'alert' : 'info'} size={15} />
                <span>{i.text}</span>
                {i.fix && <button type="button" className="text-btn" onClick={i.fix.apply}>{i.fix.label}</button>}
              </li>
            ))}
          </ul>
        )}
        <div className="footer-actions">
          <button type="button" className="btn ghost" onClick={props.onReset} disabled={props.busy}>Reset</button>
          <button type="submit" className="btn primary grow" disabled={props.busy || blocking} data-testid="execute">
            <Icon name="play" size={15} /> {props.busy ? 'Starting…' : 'Run analysis'}
          </button>
        </div>
      </div>
    </form>
  );
}

function Label({ text, help, children }: { text: string; help?: string; children?: ReactNode }) {
  return (
    <div className="field-label">
      <span>{text}</span>
      {children}
      {help && <span className="help" title={help}><Icon name="info" size={14} /></span>}
    </div>
  );
}

function Composite({ id, c, values, setValue, pick, setPick, previews, analysis }: Parameters<typeof AnalysisForm>[0] & { id: string; c: CompositeHint }) {
  if (c.widget === 'map-point' && c.lon && c.lat) {
    const lon = values[c.lon];
    const lat = values[c.lat];
    // Elevation under the point from any DEM preview on this form.
    const dem = Object.values(previews).find((p) => p.preview?.kind === 'dem')?.preview;
    const z = dem?.kind === 'dem' ? dem.sample(num(lon), num(lat)) : undefined;
    const active = pick === 'point';
    return (
      <div className="field">
        <Label text={c.label ?? id} help={c.help} />
        <div className="point-row">
          <label className="mini"><small>Lat</small>
            <input type="number" step="any" value={String(lat ?? '')} onChange={(e) => setValue(c.lat!, e.target.value === '' ? '' : Number(e.target.value))} />
          </label>
          <label className="mini"><small>Lon</small>
            <input type="number" step="any" value={String(lon ?? '')} onChange={(e) => setValue(c.lon!, e.target.value === '' ? '' : Number(e.target.value))} />
          </label>
          <button type="button" className={`btn ${active ? 'accent' : 'ghost'} icon-btn`} onClick={() => setPick(active ? null : 'point')}
            title="Pick on map" aria-pressed={active}>
            <Icon name="pin" size={16} /> {active ? 'Picking…' : 'Pick on map'}
          </button>
        </div>
        {z !== undefined && <small className="field-note">Ground elevation here ≈ {Math.round(z)} m (from the elevation model preview)</small>}
      </div>
    );
  }
  if (c.widget === 'time-range' && c.start && c.end) {
    const toLocal = (v: unknown) => String(v ?? '').replace(/Z$/, '').slice(0, 16);
    const fromLocal = (s: string) => (s ? `${s}:00${c.valueFormat === 'iso' ? 'Z' : ''}` : '');
    return (
      <div className="field">
        <Label text={c.label ?? id} help={c.help} />
        <div className="range-row">
          <label className="mini"><small>From</small>
            <input type="datetime-local" value={toLocal(values[c.start])} onChange={(e) => setValue(c.start!, fromLocal(e.target.value))} />
          </label>
          <label className="mini"><small>To</small>
            <input type="datetime-local" value={toLocal(values[c.end])} onChange={(e) => setValue(c.end!, fromLocal(e.target.value))} />
          </label>
        </div>
      </div>
    );
  }
  void analysis;
  return null;
}

function Input(props: Parameters<typeof AnalysisForm>[0] & { id: string; d: InputDescription; h: InputHint }) {
  const { id, d, h, values, setValue } = props;
  const label = h.label ?? d.title ?? id;
  const v = values[id];

  switch (h.widget) {
    case 'slider': {
      const f = h.display?.factor ?? 1;
      const shown = num(v) * f;
      const unit = h.display?.unit ?? h.unit ?? '';
      return (
        <div className="field">
          <Label text={label} help={h.help}>
            <span className="value-pill">{Number.isFinite(shown) ? shown.toFixed(h.display?.decimals ?? 0) : '—'} {unit}</span>
          </Label>
          <input type="range" min={h.min} max={h.max} step={h.step} value={num(v)} onChange={(e) => setValue(id, Number(e.target.value))} />
          <div className="range-scale"><small>{((h.min ?? 0) * f).toLocaleString()} {unit}</small><small>{((h.max ?? 0) * f).toLocaleString()} {unit}</small></div>
        </div>
      );
    }
    case 'select':
      return (
        <div className="field">
          <Label text={label} help={h.help} />
          <select value={String(v ?? '')} onChange={(e) => {
            const o = h.options?.find((x) => String(x.value) === e.target.value);
            setValue(id, o ? o.value : e.target.value);
          }}>
            {(h.options ?? []).map((o) => <option key={String(o.value)} value={String(o.value)}>{o.label}</option>)}
          </select>
        </div>
      );
    case 'dataset':
      return <Dataset {...props} label={label} />;
    case 'map-bbox':
      return <BboxField {...props} label={label} />;
    case 'date-interval': {
      const [a, b] = intervalToDates(v);
      return (
        <div className="field">
          <Label text={label} help={h.help} />
          <div className="range-row">
            <label className="mini"><small>From</small><input type="date" value={a} onChange={(e) => setValue(id, datesToInterval(e.target.value, b))} /></label>
            <label className="mini"><small>To</small><input type="date" value={b} onChange={(e) => setValue(id, datesToInterval(a, e.target.value))} /></label>
          </div>
        </div>
      );
    }
    default: {
      const numeric = d.schema.type === 'number' || d.schema.type === 'integer';
      return (
        <div className="field">
          <Label text={label} help={h.help ?? d.description} />
          {d.schema.type === 'boolean'
            ? <input type="checkbox" checked={Boolean(v)} onChange={(e) => setValue(id, e.target.checked)} />
            : <input type={numeric ? 'number' : 'text'} step="any" value={String(v ?? '')}
                onChange={(e) => setValue(id, numeric ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value)} />}
        </div>
      );
    }
  }
}

function Dataset(props: Parameters<typeof AnalysisForm>[0] & { id: string; d: InputDescription; h: InputHint; label: string }) {
  const { id, d, h, values, setValue, uploads, previews, label } = props;
  const fileInput = useRef<HTMLInputElement>(null);
  const sample = typeof d.schema.default === 'string' ? d.schema.default : undefined;
  const accepted = uploads.filter((u) => !h.accept?.length || h.accept.some((ext) => u.name.toLowerCase().endsWith(ext)));
  const current = String(values[id] ?? '');
  const p = previews[id];
  return (
    <div className="field">
      <Label text={label} help={h.help} />
      <div className="dataset-list" role="radiogroup" aria-label={label}>
        {sample && (
          <button type="button" role="radio" aria-checked={current === sample} className={`dataset-option ${current === sample ? 'selected' : ''}`} onClick={() => setValue(id, sample)}>
            <Icon name="data" size={16} />
            <span><strong>Sample data</strong><small>{h.sampleLabel ?? 'Platform sample'}</small></span>
          </button>
        )}
        {accepted.map((u) => (
          <button type="button" role="radio" aria-checked={current === u.href} key={u.key} className={`dataset-option ${current === u.href ? 'selected' : ''}`} onClick={() => setValue(id, u.href)}>
            <Icon name="file" size={16} />
            <span><strong className="wrap">{u.name}</strong><small>{fmtBytes(u.size)} · your file</small></span>
          </button>
        ))}
        <button type="button" className="dataset-option add" onClick={() => fileInput.current?.click()} disabled={!!props.uploading}>
          <Icon name="upload" size={16} />
          <span><strong>{props.uploading ? `Uploading ${Math.round(props.uploading.f * 100)} %` : 'Upload a file…'}</strong>
            <small>{h.accept?.join(', ') ?? 'any file'}</small></span>
        </button>
        <input ref={fileInput} type="file" hidden accept={h.accept?.join(',')} onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) props.onUpload(f, id);
          e.target.value = '';
        }} />
      </div>
      {h.preview && p && (
        <div className={`preview-card ${p.status}`} data-testid="dataset-preview">
          {p.status === 'loading' && <span className="muted"><span className="spinner" /> Reading file preview…</span>}
          {p.status === 'error' && <span className="muted">Preview unavailable: {p.error}</span>}
          {p.status === 'ready' && p.preview?.kind === 'dem' && (
            <dl className="kv compact">
              <div><dt>Extent</dt><dd>{p.preview.bounds ? `${p.preview.bounds.map((x) => x.toFixed(2)).join(', ')}` : `not previewable (${p.preview.crs})`}</dd></div>
              <div><dt>Elevation</dt><dd>{Math.round(p.preview.min)} – {Math.round(p.preview.max)} m</dd></div>
              <div><dt>Size</dt><dd>{p.preview.width.toLocaleString()} × {p.preview.height.toLocaleString()} px</dd></div>
              <div><dt>Resolution</dt><dd>{p.preview.resolution}</dd></div>
            </dl>
          )}
          {p.status === 'ready' && p.preview?.kind === 'geoparquet' && (
            <dl className="kv compact">
              <div><dt>Rows</dt><dd>{p.preview.rows.toLocaleString()}</dd></div>
              <div><dt>Time span (UTC)</dt><dd>{p.preview.timeMin ? `${p.preview.timeMin.replace('T', ' ')} → ${p.preview.timeMax?.replace('T', ' ')}` : '—'}</dd></div>
              <div className="span2"><dt>Extent</dt><dd>{p.preview.bounds ? p.preview.bounds.map((x) => x.toFixed(2)).join(', ') : '—'}</dd></div>
            </dl>
          )}
        </div>
      )}
    </div>
  );
}

function BboxField(props: Parameters<typeof AnalysisForm>[0] & { id: string; h: InputHint; label: string }) {
  const { id, h, values, setValue, pick, setPick, useMapView, label } = props;
  const b = parseBbox(values[id]);
  const km = b ? bboxKm(b) : undefined;
  const active = pick === 'bbox';
  return (
    <div className="field">
      <Label text={label} help={h.help} />
      <div className="bbox-row">
        <button type="button" className={`btn ${active ? 'accent' : 'ghost'} icon-btn`} onClick={() => setPick(active ? null : 'bbox')} aria-pressed={active}>
          <Icon name="square" size={15} /> {active ? 'Drawing…' : 'Draw area'}
        </button>
        <button type="button" className="btn ghost" onClick={() => { const v = useMapView(); if (v) setValue(id, v.join(',')); }}>Use map view</button>
      </div>
      {b && km && (
        <small className="field-note">{km.w.toFixed(1)} × {km.h.toFixed(1)} km ({(km.w * km.h).toFixed(0)} km²) · {b.map((x) => x.toFixed(3)).join(', ')}</small>
      )}
    </div>
  );
}
