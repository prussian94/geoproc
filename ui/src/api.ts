import { accessToken } from './auth';

export interface InputDescription {
  title?: string;
  description?: string;
  schema: { type: string; format?: string; default?: unknown };
  minOccurs?: number;
}

export interface ProcessSummary {
  id: string;
  title: string;
  description?: string;
  version: string;
  jobControlOptions: string[];
}

export interface ProcessDescription extends ProcessSummary {
  inputs: Record<string, InputDescription>;
  outputs: Record<string, { title?: string }>;
}

export interface StatusInfo {
  jobID: string;
  processID: string;
  status: 'accepted' | 'running' | 'successful' | 'failed' | 'dismissed';
  created: string;
  finished?: string;
  failureCode?: string;
  timestamps?: Record<string, string | undefined>;
}

export type Results = Record<string, { href: string; type?: string }>;

export class Api {
  constructor(private readonly base: string) {}

  private async req<T>(path: string, init: RequestInit = {}): Promise<{ body: T; res: Response }> {
    const token = accessToken();
    const res = await fetch(`${this.base}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!res.ok) {
      const detail = await res.text();
      throw new Error(`${res.status}: ${detail.slice(0, 300)}`);
    }
    return { body: (await res.json()) as T, res };
  }

  async processes(): Promise<ProcessSummary[]> {
    return (await this.req<{ processes: ProcessSummary[] }>('/processes')).body.processes;
  }

  async describe(id: string): Promise<ProcessDescription> {
    return (await this.req<ProcessDescription>(`/processes/${encodeURIComponent(id)}`)).body;
  }

  async execute(id: string, inputs: Record<string, unknown>): Promise<StatusInfo> {
    return (await this.req<StatusInfo>(`/processes/${encodeURIComponent(id)}/execution`, {
      method: 'POST',
      // Sync-execute processes then answer with a results document (OGC response=document), not raw values.
      body: JSON.stringify({ inputs, response: 'document' }),
    })).body;
  }

  async job(jobId: string): Promise<StatusInfo> {
    return (await this.req<StatusInfo>(`/jobs/${jobId}`)).body;
  }

  async results(jobId: string): Promise<Results> {
    return (await this.req<Results>(`/jobs/${jobId}/results`)).body;
  }
}
