import { useEffect, useState } from 'react';
import type { OutputRef, StatusInfo } from './api';
import { fmtSeconds, fmtValue, fmtWhen, humanize, isActive, phases } from './format';
import { fmtHeadline, type Analysis } from './hints';
import { Icon } from './icons';
import { StatusChip } from './ui';

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const STEPS = ['Queued', 'Running', 'Done'];

export function RunView({ job, analysis, summary, files, onCancel, onRerun, onNew }: {
  job: StatusInfo;
  analysis?: Analysis;
  summary: Record<string, unknown> | null;
  files: Record<string, OutputRef>;
  onCancel: () => void;
  onRerun?: () => void;
  onNew: () => void;
}) {
  const active = isActive(job);
  const now = useNow(active);
  const step = job.status === 'accepted' ? 0 : job.status === 'running' ? 1 : 2;
  const elapsed = active ? (now - Date.parse(job.created)) / 1000 : undefined;
  const headline = analysis?.ui.results?.headline ?? [];
  const shown = new Set(['previewBounds', ...headline.map((h) => h.key)]);
  const details = summary ? Object.entries(summary).filter(([k, v]) => !shown.has(k) && v !== null && typeof v !== 'object') : [];

  return (
    <div className="run-view" data-testid="job" data-status={job.status}>
      <div className="run-head">
        <StatusChip status={job.status} />
        <small className="muted">Started {fmtWhen(job.created)} · <code title={job.jobID}>{job.jobID.slice(0, 8)}</code></small>
      </div>

      <ol className="stepper">
        {STEPS.map((s, i) => (
          <li key={s} className={i < step || job.status === 'successful' ? 'done' : i === step ? (active ? 'current' : job.status) : ''}>
            <span className="bullet">{i < step || job.status === 'successful' ? <Icon name="check" size={12} /> : i + 1}</span>
            {i === 2 && !active ? (job.status === 'successful' ? 'Completed' : job.status === 'failed' ? 'Failed' : 'Cancelled') : s}
          </li>
        ))}
      </ol>

      {active && (
        <div className="run-live">
          <span className="spinner" />
          <span>{job.status === 'accepted' ? 'Starting a compute container…' : 'Processing your analysis…'}</span>
          <strong>{fmtSeconds(elapsed)}</strong>
          <button className="text-btn danger" onClick={onCancel}>Cancel</button>
        </div>
      )}

      {job.status === 'failed' && (
        <div className="callout error">
          <Icon name="alert" size={18} />
          <div>
            <strong>The analysis could not complete</strong>
            <p>{job.message ?? 'The process exited with an error.'}</p>
            {job.failureCode && <small className="muted">code {job.failureCode}</small>}
          </div>
        </div>
      )}

      {summary && (
        <section className="results" data-testid="summary">
          {headline.length > 0 && (
            <div className="metrics">
              {headline.map((h) => (
                <div key={h.key} className="metric">
                  <span className="metric-value">{fmtHeadline(h, summary[h.key])}{h.unit && summary[h.key] !== undefined ? <small> {h.unit}</small> : null}</span>
                  <span className="metric-label">{h.label}</span>
                </div>
              ))}
            </div>
          )}
          {details.length > 0 && (
            <details className="more">
              <summary>All result details</summary>
              <dl className="kv compact">
                {details.map(([k, v]) => <div key={k}><dt>{humanize(k)}</dt><dd>{fmtValue(v)}</dd></div>)}
              </dl>
            </details>
          )}
        </section>
      )}

      {Object.keys(files).length > 0 && (
        <section className="downloads-section">
          <h3>Downloads</h3>
          <ul className="download-list">
            {Object.entries(files).map(([k, o]) => (
              <li key={k}>
                <a href={o.href} target="_blank" rel="noreferrer" download>
                  <Icon name="download" size={15} />
                  <span>{analysis?.ui.results?.downloads?.[k] ?? analysis?.outputs[k]?.title ?? humanize(k)}</span>
                </a>
                <small>{(o.type ?? '').split(';')[0]}</small>
              </li>
            ))}
          </ul>
          <small className="muted">Links stay valid for 15 minutes; reopen the run to refresh them.</small>
        </section>
      )}

      {job.timestamps && !active && (
        <details className="more">
          <summary>Timing</summary>
          <dl className="kv compact">
            {phases(job).map((p) => <div key={p.label}><dt>{p.label}</dt><dd>{fmtSeconds(p.s)}</dd></div>)}
          </dl>
        </details>
      )}

      {!active && (
        <div className="run-actions">
          {onRerun && <button className="btn ghost" onClick={onRerun}>Edit &amp; re-run</button>}
          <button className="btn ghost" onClick={onNew}>New analysis</button>
        </div>
      )}
    </div>
  );
}
