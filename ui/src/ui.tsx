import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import type { JobStatus } from './api';
import { Icon } from './icons';

/* ---------- toasts ---------- */
interface Toast { id: number; kind: 'info' | 'error' | 'success'; text: string }
const ToastCtx = createContext<(kind: Toast['kind'], text: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 9000 : 4500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`} data-testid={t.kind === 'error' ? 'error' : undefined}>
            <Icon name={t.kind === 'error' ? 'alert' : t.kind === 'success' ? 'check' : 'info'} size={16} />
            <span>{t.text}</span>
            <button aria-label="Dismiss" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}><Icon name="close" size={14} /></button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/* ---------- confirm dialog ---------- */
interface Ask { title: string; body: string; confirm: string; danger?: boolean; resolve: (ok: boolean) => void }
const ConfirmCtx = createContext<(title: string, body: string, confirm: string, danger?: boolean) => Promise<boolean>>(async () => false);
export const useConfirm = () => useContext(ConfirmCtx);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const open = useCallback((title: string, body: string, confirm: string, danger?: boolean) =>
    new Promise<boolean>((resolve) => setAsk({ title, body, confirm, danger, resolve })), []);
  const close = (ok: boolean) => {
    ask?.resolve(ok);
    setAsk(null);
  };
  return (
    <ConfirmCtx.Provider value={open}>
      {children}
      {ask && (
        <div className="modal-backdrop" onClick={() => close(false)}>
          <div className="modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3>{ask.title}</h3>
            <p>{ask.body}</p>
            <div className="modal-actions">
              <button className="btn ghost" onClick={() => close(false)}>Cancel</button>
              <button className={`btn ${ask.danger ? 'danger' : 'primary'}`} onClick={() => close(true)} autoFocus>{ask.confirm}</button>
            </div>
          </div>
        </div>
      )}
    </ConfirmCtx.Provider>
  );
}

/* ---------- small pieces ---------- */
const STATUS_LABEL: Record<JobStatus, string> = {
  accepted: 'Queued', running: 'Running', successful: 'Completed', failed: 'Failed', dismissed: 'Cancelled',
};
export const statusLabel = (s: JobStatus) => STATUS_LABEL[s] ?? s;

export function StatusChip({ status }: { status: JobStatus }) {
  return <span className={`chip ${status}`}>{(status === 'running' || status === 'accepted') && <span className="dot" />}{statusLabel(status)}</span>;
}

export function Empty({ icon, title, children }: { icon: string; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size={28} />
      <strong>{title}</strong>
      {children && <p>{children}</p>}
    </div>
  );
}
