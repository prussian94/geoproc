import { getToken, type UiConfig } from './auth';

export interface Schema {
  type: string;
  format?: string;
  default?: unknown;
}

export interface InputDescription {
  title?: string;
  description?: string;
  schema: Schema;
  minOccurs?: number;
}

export interface OutputDescription {
  title?: string;
  description?: string;
  schema?: Schema;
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
  outputs: Record<string, OutputDescription>;
  outputTransmission?: string[];
  'x-geoproc'?: { substrate?: string; imageDigest?: string; imageRef?: string; lambdaFunction?: string; deployedAt?: string };
}

export type JobStatus = 'accepted' | 'running' | 'successful' | 'failed' | 'dismissed';

export interface StatusInfo {
  jobID: string;
  processID: string;
  status: JobStatus;
  message?: string;
  created: string;
  finished?: string;
  failureCode?: string;
  timestamps?: Record<string, string | undefined>;
  taskSize?: { cpu?: string; memory?: string };
}

export type OutputRef = { href: string; type?: string };
export type Results = Record<string, OutputRef>;

export interface Upload {
  key: string;
  name: string;
  href: string;
  size: number;
  lastModified?: string;
}

export class ApiError extends Error {
  constructor(readonly status: number, detail: string) {
    super(detail);
  }
}

export class Api {
  constructor(private readonly cfg: UiConfig) {}

  get base(): string {
    return this.cfg.apiUrl;
  }

  private async req<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await getToken(this.cfg);
    const res = await fetch(`${this.cfg.apiUrl}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!res.ok) {
      const text = await res.text();
      let detail = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { detail?: string; message?: string };
        detail = j.detail ?? j.message ?? detail;
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, `${res.status}: ${detail}`);
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  processes = async () => (await this.req<{ processes: ProcessSummary[] }>('/processes')).processes;
  describe = (id: string) => this.req<ProcessDescription>(`/processes/${encodeURIComponent(id)}`);

  /** Async processes answer with statusInfo (201); sync ones with a results document (OGC response=document). */
  execute = (id: string, inputs: Record<string, unknown>) =>
    this.req<StatusInfo | Record<string, unknown>>(`/processes/${encodeURIComponent(id)}/execution`, {
      method: 'POST',
      body: JSON.stringify({ inputs, response: 'document' }),
    });

  jobs = async (limit = 200) => (await this.req<{ jobs: StatusInfo[] }>(`/jobs?limit=${limit}`)).jobs;
  job = (jobId: string) => this.req<StatusInfo>(`/jobs/${jobId}`);
  results = (jobId: string) => this.req<Results>(`/jobs/${jobId}/results`);
  dismiss = (jobId: string) => this.req<StatusInfo>(`/jobs/${jobId}`, { method: 'DELETE' });

  uploads = async () => (await this.req<{ uploads: Upload[] }>('/uploads')).uploads;
  /** Short-lived read URL (+ size) for browser previews of an own upload or a sample dataset. */
  datasetUrl = (href: string) => this.req<{ url: string; size: number }>(`/datasets/url?href=${encodeURIComponent(href)}`);
  /** All processes with their full descriptions (the UI needs x-geoproc.ui to build the catalog). */
  async describeAll(): Promise<ProcessDescription[]> {
    const list = await this.processes();
    return Promise.all(list.map((p) => this.describe(p.id)));
  }
  deleteUpload = (key: string) => this.req<void>(`/uploads?key=${encodeURIComponent(key)}`, { method: 'DELETE' });

  /** Presigned PUT straight to the data bucket; XHR for upload progress. */
  async upload(file: File, onProgress: (fraction: number) => void): Promise<Upload> {
    const contentType = file.type || 'application/octet-stream';
    const slot = await this.req<{ key: string; name: string; href: string; uploadUrl: string }>('/uploads', {
      method: 'POST',
      body: JSON.stringify({ filename: file.name, contentType, size: file.size }),
    });
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', slot.uploadUrl);
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`upload failed: HTTP ${xhr.status}`)));
      xhr.onerror = () => reject(new Error('upload failed: network error'));
      xhr.send(file);
    });
    return { key: slot.key, name: slot.name, href: slot.href, size: file.size, lastModified: new Date().toISOString() };
  }
}
