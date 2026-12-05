import { useCallback, useEffect, useMemo, useState } from 'react';
import { Api, type ProcessDescription, type ProcessSummary, type Results, type StatusInfo } from './api';
import { accessToken, completeLogin, login, logout, type UiConfig } from './auth';
import { ProcessForm } from './ProcessForm';
import { ResultMap, type LoadedResults } from './ResultMap';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function App({ cfg }: { cfg: UiConfig }) {
  const api = useMemo(() => new Api(cfg.apiUrl), [cfg.apiUrl]);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [processes, setProcesses] = useState<ProcessSummary[]>([]);
  const [selected, setSelected] = useState<ProcessDescription | null>(null);
  const [job, setJob] = useState<StatusInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [files, setFiles] = useState<Results>({});
  const [mapResults, setMapResults] = useState<LoadedResults | null>(null);

  useEffect(() => {
    completeLogin(cfg).then(setAuthed).catch((e) => setError(String(e)));
  }, [cfg]);

  useEffect(() => {
    if (authed) api.processes().then(setProcesses).catch((e) => setError(String(e)));
  }, [authed, api]);

  const select = async (id: string) => {
    setError(null);
    setSelected(null); // drop the previous form immediately so it cannot be submitted while loading
    setJob(null);
    setSummary(null);
    setFiles({});
    setMapResults(null);
    setSelected(await api.describe(id));
  };

  const loadResults = useCallback(async (jobId: string) => {
    const res = await api.results(jobId);
    setFiles(res);
    const sum = res.summary ? ((await (await fetch(res.summary.href)).json()) as Record<string, unknown>) : null;
    setSummary(sum);
    const vectors = await Promise.all(
      Object.entries(res)
        .filter(([, o]) => o.type?.includes('geo+json'))
        .map(async ([key, o]) => ({ key, data: (await (await fetch(o.href)).json()) as GeoJSON.FeatureCollection })),
    );
    const bounds = sum?.previewBounds as [number, number][] | undefined;
    setMapResults({ vectors, preview: res.preview && bounds ? { href: res.preview.href, bounds } : undefined });
  }, [api]);

  const execute = async (inputs: Record<string, unknown>) => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    setSummary(null);
    setFiles({});
    setMapResults(null);
    try {
      let status = await api.execute(selected.id, inputs);
      if (!status.jobID) {
        // Sync-execute processes answer with the outputs document itself.
        setSummary(status as unknown as Record<string, unknown>);
        return;
      }
      setJob(status);
      while (status.status === 'accepted' || status.status === 'running') {
        await sleep(5000);
        status = await api.job(status.jobID);
        setJob(status);
      }
      if (status.status === 'successful') await loadResults(status.jobID);
      else setError(`Job ${status.status}${status.failureCode ? ` (${status.failureCode})` : ''}`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (authed === null) return <div className="center">Loading…</div>;
  if (!authed) {
    return (
      <div className="center landing">
        <h1>geoproc-cloud</h1>
        <p>Customized geospatial analysis services — OGC API – Processes</p>
        <button onClick={() => login(cfg)} data-testid="sign-in">Sign in</button>
      </div>
    );
  }

  const elapsed = (a?: string, b?: string) => (a && b ? ((Date.parse(b) - Date.parse(a)) / 1000).toFixed(1) + ' s' : '—');

  return (
    <div className="layout">
      <aside>
        <header>
          <h1>geoproc-cloud</h1>
          <button className="link" onClick={() => logout(cfg)} disabled={!accessToken()}>Sign out</button>
        </header>
        <h2>Processes</h2>
        <ul className="catalog" data-testid="catalog">
          {processes.map((p) => (
            <li key={p.id}>
              <button className={selected?.id === p.id ? 'active' : ''} onClick={() => select(p.id)} disabled={busy}
                data-testid={`process-${p.id}`}>
                <strong>{p.title}</strong>
                <span>{p.id} · v{p.version}</span>
              </button>
            </li>
          ))}
        </ul>

        {selected && (
          <section>
            <h2>{selected.title}</h2>
            {selected.description && <p className="doc">{selected.description}</p>}
            <ProcessForm key={selected.id} desc={selected} busy={busy} onSubmit={execute} />
          </section>
        )}

        {job && (
          <section className="job" data-testid="job" data-status={job.status}>
            <h3>Job <code>{job.jobID.slice(0, 8)}</code>: <span className={`status ${job.status}`}>{job.status}</span></h3>
            {job.timestamps && (
              <table>
                <tbody>
                  <tr><td>queue</td><td>{elapsed(job.timestamps.tSubmit, job.timestamps.tDequeue)}</td></tr>
                  <tr><td>provisioning</td><td>{elapsed(job.timestamps.tTaskStart, job.timestamps.tProcStart)}</td></tr>
                  <tr><td>execution</td><td>{elapsed(job.timestamps.tProcStart, job.timestamps.tProcEnd)}</td></tr>
                  <tr><td>total</td><td>{elapsed(job.timestamps.tSubmit, job.timestamps.tPersist)}</td></tr>
                </tbody>
              </table>
            )}
          </section>
        )}

        {summary && (
          <section className="summary" data-testid="summary">
            <h3>Summary</h3>
            <table>
              <tbody>
                {Object.entries(summary)
                  .filter(([k, v]) => k !== 'previewBounds' && typeof v !== 'object')
                  .map(([k, v]) => <tr key={k}><td>{k}</td><td>{String(v)}</td></tr>)}
              </tbody>
            </table>
          </section>
        )}

        {Object.keys(files).length > 0 && (
          <section>
            <h3>Outputs</h3>
            <ul className="files">
              {Object.entries(files).map(([k, o]) => (
                <li key={k}><a href={o.href} target="_blank" rel="noreferrer">{k}</a> <small>{o.type}</small></li>
              ))}
            </ul>
          </section>
        )}

        {error && <p className="error" data-testid="error">{error}</p>}
      </aside>
      <main>
        <ResultMap results={mapResults} />
      </main>
    </div>
  );
}
