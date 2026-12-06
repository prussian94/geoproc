import { useRef, useState, type DragEvent } from 'react';
import type { StatusInfo, Upload } from './api';
import { fmtBytes, fmtSeconds, fmtWhen, isActive, seconds } from './format';
import type { Analysis } from './hints';
import { Icon } from './icons';
import { Empty, StatusChip } from './ui';

const ext = (name: string) => (name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? '');
const fileKind = (name: string) =>
  ({ '.tif': 'GeoTIFF', '.tiff': 'GeoTIFF', '.parquet': 'GeoParquet', '.geojson': 'GeoJSON', '.json': 'JSON' } as Record<string, string>)[ext(name)] ?? 'File';

/* ---------- Home: the analysis catalog ---------- */
export function HomePage({ analyses, runs, onOpen, onOpenRun, onAllRuns }: {
  analyses: Analysis[];
  runs: StatusInfo[];
  onOpen: (id: string) => void;
  onOpenRun: (j: StatusInfo) => void;
  onAllRuns: () => void;
}) {
  const name = (id: string) => analyses.find((a) => a.id === id)?.ui.product.name;
  const recent = runs.filter((r) => name(r.processID)).slice(0, 5);
  return (
    <div className="page">
      <header className="page-head">
        <h1>Analyses</h1>
        <p className="muted">Choose an analysis, set it up on the map and run it in the cloud.</p>
      </header>
      <div className="catalog" data-testid="catalog">
        {analyses.length === 0 && <div className="skeleton-card" />}
        {analyses.map((a) => (
          <button key={a.id} className="analysis-card" onClick={() => onOpen(a.id)} data-testid={`process-${a.id}`}>
            <span className={`analysis-icon icon-${a.ui.product.icon ?? 'analyses'}`}><Icon name={a.ui.product.icon ?? 'analyses'} size={22} /></span>
            <span className="analysis-text">
              <small className="eyebrow">{a.ui.product.category}</small>
              <strong>{a.ui.product.name}</strong>
              <span>{a.ui.product.summary}</span>
            </span>
          </button>
        ))}
      </div>
      <header className="section-head">
        <h2>Recent runs</h2>
        {recent.length > 0 && <button className="text-btn" onClick={onAllRuns}>View all</button>}
      </header>
      {recent.length === 0 ? (
        <p className="muted small">Your runs will appear here.</p>
      ) : (
        <ul className="run-list compact">
          {recent.map((r) => (
            <li key={r.jobID}>
              <button onClick={() => onOpenRun(r)}>
                <span><strong>{name(r.processID)}</strong><small>{fmtWhen(r.created)}</small></span>
                <StatusChip status={r.status} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ---------- Runs: history ---------- */
export function RunsPage({ runs, analyses, loading, onOpen, onCancel, onRefresh }: {
  runs: StatusInfo[];
  analyses: Analysis[];
  loading: boolean;
  onOpen: (j: StatusInfo) => void;
  onCancel: (j: StatusInfo) => void;
  onRefresh: () => void;
}) {
  const byId = new Map(analyses.map((a) => [a.id, a]));
  const visible = runs.filter((r) => byId.has(r.processID));
  return (
    <div className="page">
      <header className="page-head row">
        <div>
          <h1>Runs</h1>
          <p className="muted">Every analysis you started. Open one to see its results on the map.</p>
        </div>
        <button className="btn ghost" onClick={onRefresh} disabled={loading}><Icon name="refresh" size={15} /> {loading ? 'Refreshing' : 'Refresh'}</button>
      </header>
      {visible.length === 0 && !loading ? (
        <Empty icon="runs" title="No runs yet">Start an analysis from the Analyses page.</Empty>
      ) : (
        <ul className="run-list" data-testid="job-list">
          {visible.map((r) => {
            const a = byId.get(r.processID)!;
            return (
              <li key={r.jobID}>
                <button onClick={() => onOpen(r)}>
                  <span className={`analysis-icon small icon-${a.ui.product.icon}`}><Icon name={a.ui.product.icon ?? 'analyses'} size={16} /></span>
                  <span className="grow">
                    <strong>{a.ui.product.name}</strong>
                    <small>{fmtWhen(r.created)} · {fmtSeconds(seconds(r.timestamps?.tSubmit, r.timestamps?.tPersist))}</small>
                  </span>
                  <StatusChip status={r.status} />
                </button>
                {isActive(r) && <button className="text-btn danger" onClick={() => onCancel(r)}>Cancel</button>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* ---------- Data: library ---------- */
export function DataPage({ uploads, analyses, uploading, onUpload, onDelete, onUse }: {
  uploads: Upload[];
  analyses: Analysis[];
  uploading: { name: string; f: number } | null;
  onUpload: (files: File[]) => void;
  onDelete: (u: Upload) => void;
  onUse: (analysisId: string, inputId: string, u: Upload) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  // Analyses whose dataset inputs accept this file type (from UI hints).
  const usableIn = (u: Upload) =>
    analyses.flatMap((a) => Object.entries(a.ui.inputs ?? {})
      .filter(([, h]) => h.widget === 'dataset' && h.accept?.includes(ext(u.name)))
      .map(([inputId]) => ({ a, inputId })));
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrag(false);
    onUpload(Array.from(e.dataTransfer.files));
  };
  return (
    <div className="page">
      <header className="page-head">
        <h1>Data</h1>
        <p className="muted">Your own inputs: elevation models (GeoTIFF/COG) and AIS positions (GeoParquet). Files are private to your account.</p>
      </header>
      <div className={`dropzone ${drag ? 'drag' : ''}`} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
        onDrop={onDrop} onClick={() => input.current?.click()} role="button" tabIndex={0}>
        <input ref={input} type="file" multiple hidden onChange={(e) => { onUpload(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        <Icon name="upload" size={24} />
        {uploading ? (
          <div className="progress">
            <span>Uploading {uploading.name} — {Math.round(uploading.f * 100)} %</span>
            <div className="bar"><div style={{ width: `${uploading.f * 100}%` }} /></div>
          </div>
        ) : (
          <span><strong>Drop files here</strong> or click to browse · up to 5 GB each</span>
        )}
      </div>
      {uploads.length === 0 ? (
        <Empty icon="data" title="No files yet">Upload a DEM or an AIS GeoParquet to use it in an analysis.</Empty>
      ) : (
        <ul className="file-list">
          {uploads.map((u) => {
            const uses = usableIn(u);
            return (
              <li key={u.key}>
                <span className="file-badge">{fileKind(u.name)}</span>
                <span className="grow">
                  <strong className="wrap">{u.name}</strong>
                  <small>{fmtBytes(u.size)} · uploaded {fmtWhen(u.lastModified)}</small>
                </span>
                {uses.map(({ a, inputId }) => (
                  <button key={a.id + inputId} className="btn ghost small" onClick={() => onUse(a.id, inputId, u)}>Use in {a.ui.product.name}</button>
                ))}
                <button className="icon-only danger" aria-label={`Delete ${u.name}`} onClick={() => onDelete(u)}><Icon name="trash" size={16} /></button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
