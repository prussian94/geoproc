import { useState, type FormEvent } from 'react';
import type { ProcessDescription } from './api';

/** Execution form generated from the OGC process description (P2): zero per-process UI code. */
export function ProcessForm({ desc, busy, onSubmit }: {
  desc: ProcessDescription;
  busy: boolean;
  onSubmit: (inputs: Record<string, unknown>) => void;
}) {
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    Object.fromEntries(
      Object.entries(desc.inputs).map(([k, i]) => [
        k,
        i.schema.type === 'boolean' ? Boolean(i.schema.default) : i.schema.default === undefined ? '' : String(i.schema.default),
      ]),
    ),
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const inputs: Record<string, unknown> = {};
    for (const [k, i] of Object.entries(desc.inputs)) {
      const v = values[k];
      if (v === '' || v === undefined) continue;
      inputs[k] = i.schema.type === 'number' || i.schema.type === 'integer' ? Number(v) : v;
    }
    onSubmit(inputs);
  };

  return (
    <form onSubmit={submit} className="process-form" data-testid="process-form" data-process-id={desc.id}>
      {Object.entries(desc.inputs).map(([k, i]) => {
        const required = (i.minOccurs ?? 1) > 0 && i.schema.default === undefined;
        const common = { id: `in-${k}`, name: k, disabled: busy };
        return (
          <label key={k} htmlFor={`in-${k}`}>
            <span>
              {i.title ?? k}
              {required && <em> *</em>}
            </span>
            {i.schema.type === 'boolean' ? (
              <input {...common} type="checkbox" checked={Boolean(values[k])}
                onChange={(e) => setValues({ ...values, [k]: e.target.checked })} />
            ) : (
              <input {...common} required={required}
                type={i.schema.type === 'number' || i.schema.type === 'integer' ? 'number' : 'text'}
                step={i.schema.type === 'integer' ? 1 : 'any'}
                value={String(values[k] ?? '')}
                onChange={(e) => setValues({ ...values, [k]: e.target.value })} />
            )}
            {i.description && <small>{i.description}</small>}
          </label>
        );
      })}
      <button type="submit" disabled={busy} data-testid="execute">
        {busy ? 'Running…' : 'Execute'}
      </button>
    </form>
  );
}
