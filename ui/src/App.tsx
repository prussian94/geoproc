import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Api, type OutputRef, type Results, type StatusInfo, type Upload } from './api';
import { completeLogin, login, logout, sessionEmail, type UiConfig } from './auth';
import { AnalysisForm, bboxKm, parseBbox, type Issue, type PreviewState, type Values } from './AnalysisForm';
import { isActive, sleep } from './format';
import { uiOf, type Analysis } from './hints';
import { Icon } from './icons';
import { MapCanvas, type Bbox, type DatasetOverlay, type LoadedResults, type Overlays } from './MapCanvas';
import { DataPage, HomePage, RunsPage } from './pages';
import { previewDem, previewParquet } from './previews';
import { RunView } from './RunView';
import { ConfirmProvider, ToastProvider, useConfirm, useToast } from './ui';

type Route = { page: 'home' } | { page: 'analysis'; id: string } | { page: 'run'; id: string } | { page: 'runs' } | { page: 'data' };

function parseRoute(hash: string): Route {
  const [, a, b] = hash.replace(/^#/, '').split('/');
  if (a === 'a' && b) return { page: 'analysis', id: decodeURIComponent(b) };
  if (a === 'run' && b) return { page: 'run', id: b };
  if (a === 'runs') return { page: 'runs' };
  if (a === 'data') return { page: 'data' };
  return { page: 'home' };
}
const go = (path: string) => { location.hash = path; };

function useRoute(): Route {
  const [r, setR] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => setR(parseRoute(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return r;
}

const isRef = (v: unknown): v is OutputRef => !!v && typeof v === 'object' && typeof (v as OutputRef).href === 'string';
const RUN_INPUTS_KEY = 'geoproc.runInputs';
const runInputs = (): Record<string, { analysis: string; inputs: Values }> => JSON.parse(localStorage.getItem(RUN_INPUTS_KEY) ?? '{}');
const ext = (name: string) => (name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? '');

function defaultsOf(a: Analysis): Values {
  return Object.fromEntries(Object.entries(a.inputs).map(([k, i]) => [k, i.schema.default ?? '']));
}

function overlaysOf(a: Analysis | undefined, v: Values | undefined): Overlays {
  if (!a || !v) return {};
  const o: Overlays = {};
  for (const [cid, c] of Object.entries(a.ui.composites ?? {})) {
    if (c.widget === 'map-point' && c.lon && c.lat && Number.isFinite(Number(v[c.lon])) && Number.isFinite(Number(v[c.lat])) && v[c.lon] !== '' && v[c.lat] !== '') {
      o.point = [Number(v[c.lon]), Number(v[c.lat])];
      const radiusId = Object.entries(a.ui.inputs ?? {}).find(([, h]) => h.mapCircle === cid)?.[0];
      if (radiusId) o.radiusM = Number(v[radiusId]);
    }
  }
  const bboxId = Object.entries(a.ui.inputs ?? {}).find(([, h]) => h.widget === 'map-bbox')?.[0];
  if (bboxId) o.bbox = parseBbox(v[bboxId]);
  return o;
}

function focusBounds(o: Overlays): Bbox | undefined {
  if (o.bbox) return o.bbox;
  if (o.point) {
    const r = (o.radiusM ?? 5000) * 1.1;
    const dLat = r / 111_320;
    const dLon = r / (111_320 * Math.cos((o.point[1] * Math.PI) / 180));
    return [o.point[0] - dLon, o.point[1] - dLat, o.point[0] + dLon, o.point[1] + dLat];
  }
  return undefined;
}

export function App({ cfg }: { cfg: UiConfig }) {
  return (
    <ToastProvider>
      <ConfirmProvider>
        <Shell cfg={cfg} />
      </ConfirmProvider>
    </ToastProvider>
  );
}

function Shell({ cfg }: { cfg: UiConfig }) {
  const api = useMemo(() => new Api(cfg), [cfg]);
  const toast = useToast();
  const confirm = useConfirm();
  const route = useRoute();
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [analyses, setAnalyses] = useState<Analysis[]>([]);
  const [values, setValues] = useState<Record<string, Values>>({});
  const [previews, setPreviews] = useState<Record<string, Record<string, PreviewState>>>({});
  const [pick, setPick] = useState<'point' | 'bbox' | null>(null);
  const [sceneCounts, setSceneCounts] = useState<Record<string, number | 'loading' | 'error'> | null>(null);
  const [runs, setRuns] = useState<StatusInfo[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [uploading, setUploading] = useState<{ name: string; f: number } | null>(null);
  const [job, setJob] = useState<StatusInfo | null>(null);
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [files, setFiles] = useState<Results>({});
  const [results, setResults] = useState<LoadedResults | null>(null);
  const [starting, setStarting] = useState(false);
  const [menu, setMenu] = useState(false);
  const watch = useRef(0);
  const viewRef = useRef<(() => Bbox) | null>(null);
  const autoAdjust = useRef<Record<string, string>>({}); // analysis.input -> href already auto-adjusted for

  const err = useCallback((e: unknown) => toast('error', e instanceof Error ? e.message : String(e)), [toast]);

  useEffect(() => { completeLogin(cfg).then(setAuthed).catch(err); }, [cfg, err]);

  const refreshRuns = useCallback(async () => {
    setRunsLoading(true);
    try { setRuns(await api.jobs()); } catch (e) { err(e); } finally { setRunsLoading(false); }
  }, [api, err]);
  const refreshUploads = useCallback(() => api.uploads().then(setUploads).catch(err), [api, err]);

  useEffect(() => {
    if (!authed) return;
    api.describeAll()
      .then((all) => {
        const hinted = all.filter((d) => uiOf(d)?.product).map((d) => ({ ...d, ui: uiOf(d)! }) as Analysis)
          .sort((x, y) => (x.ui.product.order ?? 99) - (y.ui.product.order ?? 99));
        setAnalyses(hinted);
        setValues((prev) => Object.fromEntries(hinted.map((a) => [a.id, prev[a.id] ?? defaultsOf(a)])));
      })
      .catch(err);
    void refreshRuns();
    void refreshUploads();
  }, [authed, api, err, refreshRuns, refreshUploads]);

  useEffect(() => {
    if (!runs.some(isActive)) return;
    const t = setTimeout(() => void refreshRuns(), 10_000);
    return () => clearTimeout(t);
  }, [runs, refreshRuns]);

  const current = route.page === 'analysis' ? analyses.find((a) => a.id === route.id) : undefined;
  const runAnalysis = job ? analyses.find((a) => a.id === job.processID) : undefined;
  const setValue = useCallback((aid: string, k: string, v: unknown) =>
    setValues((all) => ({ ...all, [aid]: { ...all[aid], [k]: v } })), []);

  useEffect(() => { setPick(null); }, [route.page, current?.id]);

  /* ---------- dataset previews + auto-adjustments ---------- */
  useEffect(() => {
    if (!current) return;
    const v = values[current.id] ?? {};
    for (const [inputId, h] of Object.entries(current.ui.inputs ?? {})) {
      if (h.widget !== 'dataset' || !h.preview) continue;
      const href = String(v[inputId] ?? '');
      const have = previews[current.id]?.[inputId];
      if (!href || have?.href === href) continue;
      const put = (s: PreviewState) => setPreviews((p) => ({ ...p, [current.id]: { ...p[current.id], [inputId]: s } }));
      put({ href, status: 'loading' });
      (async () => {
        try {
          const { url, size } = await api.datasetUrl(href);
          const preview = h.preview === 'dem' ? await previewDem(url) : await previewParquet(url, size, h.timeColumn);
          put({ href, status: 'ready', preview });
        } catch (e) {
          put({ href, status: 'error', error: e instanceof Error ? e.message : String(e) });
        }
      })();
    }
  }, [current, values, previews, api]);

  // When a newly chosen dataset is ready: keep the observer inside the DEM / snap the time window to the data.
  useEffect(() => {
    if (!current) return;
    const v = values[current.id] ?? {};
    for (const [inputId, h] of Object.entries(current.ui.inputs ?? {})) {
      const p = previews[current.id]?.[inputId];
      const key = `${current.id}.${inputId}`;
      if (p?.status !== 'ready' || !p.preview || autoAdjust.current[key] === p.href) continue;
      autoAdjust.current[key] = p.href;
      const pv = p.preview;
      if (h.contains && pv.kind === 'dem' && pv.bounds) {
        const c = current.ui.composites?.[h.contains];
        if (c?.lon && c.lat) {
          const lon = Number(v[c.lon]); const lat = Number(v[c.lat]);
          const b = pv.bounds;
          if (!(lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3])) {
            setValue(current.id, c.lon, Number(((b[0] + b[2]) / 2).toFixed(5)));
            setValue(current.id, c.lat, Number(((b[1] + b[3]) / 2).toFixed(5)));
            toast('info', 'The observation point was moved to the centre of the elevation model. Click the map to place it.');
          }
        }
      }
      if (h.fills && pv.kind === 'geoparquet' && pv.timeMin && pv.timeMax) {
        const c = current.ui.composites?.[h.fills];
        if (c?.start && c.end) {
          const end = new Date(`${pv.timeMax}Z`);
          end.setUTCMinutes(end.getUTCMinutes() + 1, 0, 0);
          const z = c.valueFormat === 'iso' ? 'Z' : '';
          setValue(current.id, c.start, `${pv.timeMin.slice(0, 16)}:00${z}`);
          setValue(current.id, c.end, `${end.toISOString().slice(0, 16)}:00${z}`);
          if (p.href !== current.inputs[inputId]?.schema.default) toast('info', 'Time window set to the span of the data.');
        }
      }
    }
  }, [current, previews, values, setValue, toast]);

  /* ---------- scene availability (STAC) ---------- */
  useEffect(() => {
    setSceneCounts(null);
    const sc = current?.ui.sceneCheck;
    if (!current || !sc) return;
    const v = values[current.id] ?? {};
    const bbox = parseBbox(v[sc.bbox]);
    if (!bbox) return;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      setSceneCounts(Object.fromEntries(sc.periods.map((p) => [p, 'loading'])));
      const out: Record<string, number | 'error'> = {};
      await Promise.all(sc.periods.map(async (p) => {
        try {
          const body = { collections: [sc.collection], bbox, datetime: String(v[p]), limit: 100,
            ...(sc.maxCloudCover ? { query: { 'eo:cloud_cover': { lt: Number(v[sc.maxCloudCover]) } } } : {}) };
          const r = await fetch(sc.stacSearch, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal });
          const j = (await r.json()) as { numberMatched?: number; features?: unknown[] };
          out[p] = j.numberMatched ?? j.features?.length ?? 0;
        } catch {
          out[p] = 'error';
        }
      }));
      if (!ctrl.signal.aborted) setSceneCounts(out);
    }, 700);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [current, current && values[current.id]]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------- validation ---------- */
  const issues: Issue[] = useMemo(() => {
    if (!current) return [];
    const v = values[current.id] ?? {};
    const out: Issue[] = [];
    for (const [k, d] of Object.entries(current.inputs)) {
      if ((d.minOccurs ?? 1) > 0 && d.schema.default === undefined && (v[k] === '' || v[k] === undefined)) {
        out.push({ level: 'error', text: `${current.ui.inputs?.[k]?.label ?? d.title ?? k} is required.` });
      }
    }
    for (const [inputId, h] of Object.entries(current.ui.inputs ?? {})) {
      const p = previews[current.id]?.[inputId];
      if (h.contains && p?.status === 'ready' && p.preview?.kind === 'dem' && p.preview.bounds) {
        const c = current.ui.composites?.[h.contains];
        const b = p.preview.bounds;
        const lon = Number(v[c?.lon ?? '']); const lat = Number(v[c?.lat ?? '']);
        const radiusId = Object.entries(current.ui.inputs ?? {}).find(([, x]) => x.mapCircle === h.contains)?.[0];
        const r = radiusId ? Number(v[radiusId]) : 0;
        const dLat = r / 111_320; const dLon = r / (111_320 * Math.cos((lat * Math.PI) / 180));
        const moveIn = { label: 'Move inside', apply: () => {
          setValue(current.id, c!.lon!, Number(((b[0] + b[2]) / 2).toFixed(5)));
          setValue(current.id, c!.lat!, Number(((b[1] + b[3]) / 2).toFixed(5)));
        } };
        if (!(lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3])) {
          out.push({ level: 'error', text: 'The observation point is outside the elevation model.', fix: moveIn });
        } else if (lon - dLon < b[0] || lon + dLon > b[2] || lat - dLat < b[1] || lat + dLat > b[3]) {
          out.push({ level: 'error', text: 'The range reaches beyond the elevation model. Reduce the range or move the point inwards.', fix: moveIn });
        }
      }
      if (h.preview && p?.status === 'error') out.push({ level: 'warn', text: `Could not preview the selected ${h.label?.toLowerCase() ?? 'file'}; it is checked when the run starts.` });
      if (h.fills && p?.status === 'ready' && p.preview?.kind === 'geoparquet' && p.preview.timeMin) {
        const c = current.ui.composites?.[h.fills];
        const s = String(v[c?.start ?? '']); const e = String(v[c?.end ?? '']);
        if (e.slice(0, 19) <= p.preview.timeMin || s.slice(0, 19) > (p.preview.timeMax ?? '')) {
          out.push({ level: 'warn', text: 'The time window does not overlap the data; the result will be empty.' });
        }
      }
      if (h.widget === 'map-bbox') {
        const b = parseBbox(v[inputId]);
        if (!b) out.push({ level: 'error', text: 'Draw an area of interest on the map.' });
        else if (h.maxSpanKm) {
          const km = bboxKm(b);
          if (km.w > h.maxSpanKm || km.h > h.maxSpanKm) out.push({ level: 'warn', text: `Large area (${km.w.toFixed(0)} × ${km.h.toFixed(0)} km): the run can take a long time.` });
        }
      }
    }
    for (const c of Object.values(current.ui.composites ?? {})) {
      if (c.widget === 'time-range' && c.start && c.end && String(v[c.end]) <= String(v[c.start])) {
        out.push({ level: 'error', text: 'The time window ends before it starts.' });
      }
    }
    if (sceneCounts) for (const [p, n] of Object.entries(sceneCounts)) {
      if (n === 0) out.push({ level: 'warn', text: `No Sentinel-2 scenes for “${current.ui.inputs?.[p]?.label ?? p}” at this cloud limit.` });
    }
    return out;
  }, [current, values, previews, sceneCounts, setValue]);

  /* ---------- runs ---------- */
  const showOutputs = useCallback(async (res: Record<string, unknown>, a?: Analysis) => {
    const refs = Object.fromEntries(Object.entries(res).filter(([, v]) => isRef(v))) as Results;
    setFiles(refs);
    const sum = refs.summary ? ((await (await fetch(refs.summary.href)).json()) as Record<string, unknown>) : null;
    setSummary(sum);
    const vectors = await Promise.all(Object.entries(refs).filter(([, o]) => o.type?.includes('geo+json'))
      .map(async ([key, o]) => ({ key, data: (await (await fetch(o.href)).json()) as GeoJSON.FeatureCollection })));
    const bounds = sum?.previewBounds as [number, number][] | undefined;
    setResults({ vectors, preview: refs.preview && bounds ? { href: refs.preview.href, bounds } : undefined, layerHints: a?.ui.results?.layers });
  }, []);

  const follow = useCallback(async (id: string) => {
    const my = ++watch.current;
    setSummary(null); setFiles({}); setResults(null);
    try {
      let status = await api.job(id);
      if (watch.current !== my) return;
      setJob(status);
      while (isActive(status)) {
        await sleep(4000);
        if (watch.current !== my) return;
        status = await api.job(id);
        if (watch.current !== my) return;
        setJob(status);
      }
      if (status.status === 'successful') await showOutputs(await api.results(id), analyses.find((a) => a.id === status.processID));
    } catch (e) {
      if (watch.current === my) err(e);
    } finally {
      if (watch.current === my) void refreshRuns();
    }
  }, [api, analyses, showOutputs, refreshRuns, err]);

  // open the run in the URL (after starting one, or from history / a reload)
  useEffect(() => {
    if (route.page !== 'run' || !authed || !analyses.length) return;
    if (job?.jobID === route.id && watch.current) return;
    void follow(route.id);
  }, [route, authed, analyses.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async () => {
    if (!current) return;
    const v = values[current.id] ?? {};
    const inputs: Values = {};
    for (const [k, d] of Object.entries(current.inputs)) {
      const x = v[k];
      if (x === '' || x === undefined) continue;
      inputs[k] = d.schema.type === 'number' || d.schema.type === 'integer' ? Number(x) : x;
    }
    setStarting(true);
    try {
      const r = await api.execute(current.id, inputs);
      if (!('jobID' in r) || typeof r.jobID !== 'string') throw new Error('Unexpected response from the server.');
      localStorage.setItem(RUN_INPUTS_KEY, JSON.stringify({ ...runInputs(), [r.jobID]: { analysis: current.id, inputs } }));
      watch.current++;
      setJob(r as StatusInfo);
      go(`/run/${r.jobID}`);
      void follow(r.jobID as string);
    } catch (e) {
      err(e);
    } finally {
      setStarting(false);
    }
  };

  const cancel = async (j: StatusInfo) => {
    if (!(await confirm('Cancel this run?', 'The compute container is stopped; partial results are discarded.', 'Cancel run', true))) return;
    try {
      const u = await api.dismiss(j.jobID);
      if (job?.jobID === j.jobID) { watch.current++; setJob(u); }
      void refreshRuns();
    } catch (e) { err(e); }
  };

  const rerun = () => {
    if (!job) return;
    const saved = runInputs()[job.jobID];
    if (saved) setValues((all) => ({ ...all, [saved.analysis]: { ...all[saved.analysis], ...saved.inputs } }));
    go(`/a/${encodeURIComponent(job.processID)}`);
  };

  const uploadFiles = async (list: File[], target?: { analysis: string; input: string }) => {
    for (const f of list) {
      try {
        setUploading({ name: f.name, f: 0 });
        const u = await api.upload(f, (x) => setUploading({ name: f.name, f: x }));
        toast('success', `${f.name} uploaded.`);
        if (target) setValue(target.analysis, target.input, u.href);
      } catch (e) { err(e); }
    }
    setUploading(null);
    void refreshUploads();
  };

  const removeUpload = async (u: Upload) => {
    if (!(await confirm(`Delete ${u.name}?`, 'The file is removed from your data library. Past runs keep their results.', 'Delete', true))) return;
    try { await api.deleteUpload(u.key); toast('success', `${u.name} deleted.`); void refreshUploads(); } catch (e) { err(e); }
  };

  /* ---------- map wiring ---------- */
  const v = current ? values[current.id] : undefined;
  const savedRun = route.page === 'run' ? runInputs()[route.id] : undefined;
  const overlays = route.page === 'analysis' ? overlaysOf(current, v)
    : route.page === 'run' && runAnalysis && savedRun ? overlaysOf(runAnalysis, savedRun.inputs) : {};
  const activeDataset: DatasetOverlay | null = useMemo(() => {
    if (!current) return null;
    for (const p of Object.values(previews[current.id] ?? {})) {
      if (p.status !== 'ready' || !p.preview) continue;
      if (p.preview.kind === 'dem') return { key: p.href, imageUrl: p.preview.imageUrl, corners: p.preview.corners, bounds: p.preview.bounds, sample: p.preview.sample };
      if (p.preview.kind === 'geoparquet' && p.preview.bounds) return { key: p.href, bounds: p.preview.bounds };
    }
    return null;
  }, [current, previews]);
  const focusTarget = route.page === 'analysis' ? focusBounds(overlays) ?? activeDataset?.bounds : undefined;
  const focus = focusTarget && current ? { key: `${current.id}:${activeDataset?.key ?? ''}:${overlays.point ? 'p' : ''}`, bounds: focusTarget } : undefined;

  const onPickPoint = (p: [number, number]) => {
    const c = current && Object.values(current.ui.composites ?? {}).find((x) => x.widget === 'map-point');
    if (!current || !c?.lon || !c.lat) return;
    setValue(current.id, c.lon, p[0]);
    setValue(current.id, c.lat, p[1]);
    setPick(null);
  };
  const onPickBbox = (b: Bbox) => {
    const id = current && Object.entries(current.ui.inputs ?? {}).find(([, h]) => h.widget === 'map-bbox')?.[0];
    if (!current || !id) return;
    setValue(current.id, id, b.join(','));
    setPick(null);
  };
  const markerEditable = route.page === 'analysis';

  /* ---------- screens ---------- */
  if (authed === null) return <div className="boot"><span className="spinner" /></div>;
  if (!authed) {
    return (
      <div className="landing">
        <div className="landing-card">
          <div className="brand big"><span className="logo" />geoproc</div>
          <h1>Geospatial analysis in the cloud</h1>
          <p>Terrain visibility, maritime traffic density and crop-vigor change — set up on a map, computed on demand.</p>
          <button className="btn primary large" onClick={() => login(cfg)} data-testid="sign-in">Sign in</button>
        </div>
      </div>
    );
  }

  const email = sessionEmail() ?? '';
  const nav: { page: Route['page']; label: string; icon: string; path: string }[] = [
    { page: 'home', label: 'Analyses', icon: 'analyses', path: '/' },
    { page: 'runs', label: 'Runs', icon: 'runs', path: '/runs' },
    { page: 'data', label: 'Data', icon: 'data', path: '/data' },
  ];
  const navActive = (p: Route['page']) => route.page === p || (p === 'home' && route.page === 'analysis') || (p === 'runs' && route.page === 'run');

  return (
    <div className="shell">
      <nav className="rail">
        <div className="logo" title="geoproc" />
        {nav.map((n) => (
          <button key={n.page} className={navActive(n.page) ? 'active' : ''} onClick={() => go(n.path)} title={n.label}>
            <Icon name={n.icon} size={20} />
            <span>{n.label}</span>
            {n.page === 'runs' && runs.some(isActive) && <i className="badge" />}
          </button>
        ))}
        <div className="grow" />
        <div className="account">
          <button className="avatar" onClick={() => setMenu((m) => !m)} aria-label="Account">{(email[0] ?? '?').toUpperCase()}</button>
          {menu && (
            <div className="menu" onMouseLeave={() => setMenu(false)}>
              <small>Signed in as</small>
              <strong>{email || 'user'}</strong>
              <button className="text-btn" onClick={() => logout(cfg)}>Sign out</button>
            </div>
          )}
        </div>
      </nav>

      <div className="stage">
        <MapCanvas results={route.page === 'run' ? results : null} overlays={overlays} pick={markerEditable ? pick : null}
          onPickPoint={markerEditable ? onPickPoint : undefined} onPickBbox={onPickBbox} focus={focus}
          dataset={route.page === 'analysis' ? activeDataset : null} viewRef={viewRef} />

        <aside className={`panel ${route.page === 'analysis' ? 'tall' : ''}`}>
          {route.page === 'home' && (
            <HomePage analyses={analyses} runs={runs} onOpen={(id) => go(`/a/${encodeURIComponent(id)}`)}
              onOpenRun={(j) => go(`/run/${j.jobID}`)} onAllRuns={() => go('/runs')} />
          )}

          {route.page === 'analysis' && current && v && (
            <div className="workspace">
              <header className="ws-head">
                <button className="icon-only" onClick={() => go('/')} aria-label="Back to analyses"><Icon name="back" size={18} /></button>
                <span className={`analysis-icon small icon-${current.ui.product.icon}`}><Icon name={current.ui.product.icon ?? 'analyses'} size={16} /></span>
                <div>
                  <small className="eyebrow">{current.ui.product.category}</small>
                  <h2>{current.ui.product.name}</h2>
                </div>
              </header>
              <AnalysisForm analysis={current} values={v} setValue={(k, x) => setValue(current.id, k, x)} uploads={uploads}
                onUpload={(f, input) => {
                  const accept = current.ui.inputs?.[input]?.accept;
                  if (accept?.length && !accept.includes(ext(f.name))) { toast('error', `Expected ${accept.join(' or ')} — got ${f.name}.`); return; }
                  void uploadFiles([f], { analysis: current.id, input });
                }}
                uploading={uploading} previews={previews[current.id] ?? {}} pick={pick} setPick={setPick}
                useMapView={() => viewRef.current?.()} sceneCounts={sceneCounts} issues={issues} busy={starting}
                onRun={run} onReset={() => setValues((all) => ({ ...all, [current.id]: defaultsOf(current) }))} />
            </div>
          )}
          {route.page === 'analysis' && !current && <div className="page"><span className="spinner" /></div>}

          {route.page === 'run' && (
            <div className="workspace">
              <header className="ws-head">
                <button className="icon-only" onClick={() => go('/runs')} aria-label="Back to runs"><Icon name="back" size={18} /></button>
                {runAnalysis && <span className={`analysis-icon small icon-${runAnalysis.ui.product.icon}`}><Icon name={runAnalysis.ui.product.icon ?? 'analyses'} size={16} /></span>}
                <div>
                  <small className="eyebrow">Run</small>
                  <h2>{runAnalysis?.ui.product.name ?? job?.processID ?? 'Run'}</h2>
                </div>
              </header>
              {job && job.jobID === route.id ? (
                <RunView job={job} analysis={runAnalysis} summary={summary} files={files} onCancel={() => cancel(job)}
                  onRerun={runInputs()[job.jobID] ? rerun : undefined} onNew={() => go(`/a/${encodeURIComponent(job.processID)}`)} />
              ) : <div className="page"><span className="spinner" /></div>}
            </div>
          )}

          {route.page === 'runs' && (
            <RunsPage runs={runs} analyses={analyses} loading={runsLoading} onOpen={(j) => go(`/run/${j.jobID}`)} onCancel={cancel} onRefresh={refreshRuns} />
          )}

          {route.page === 'data' && (
            <DataPage uploads={uploads} analyses={analyses} uploading={uploading} onUpload={(fs) => void uploadFiles(fs)} onDelete={removeUpload}
              onUse={(aid, input, u) => { setValue(aid, input, u.href); go(`/a/${encodeURIComponent(aid)}`); }} />
          )}
        </aside>
      </div>
    </div>
  );
}
