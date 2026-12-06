/** Registry record for a deployed process (Ch. 4.4). */
export interface ProcessRecord {
  processId: string;
  version: string;
  /** Mutable reference the user deployed (repo:tag) — audit only; launches use the digest. */
  imageRef?: string;
  /** OCI image digest pinned at deploy time (P6); 'lambda' class carries a function name instead. */
  imageDigest?: string;
  /** Per-process Fargate task definition registered at deploy time. */
  taskDefArn?: string;
  /** Lambda function name for the FaaS-class sync path (descriptor-driven substrate selection, P3). */
  lambdaFunction?: string;
  substrate: 'lambda' | 'fargate';
  owner: string;
  status?: 'active' | 'retired';
  createdAt: string;
  descriptor: CwlDescriptor;
}

/** Minimal single-step CWL application package (OGC 20-089r1 profile, Ch. 3.4). */
export interface CwlDescriptor {
  cwlVersion: string;
  class: 'Workflow';
  id: string;
  label?: string;
  doc?: string;
  inputs: Record<string, CwlParameter>;
  outputs: Record<string, CwlParameter>;
  hints?: Record<string, unknown>;
}

export interface CwlParameter {
  type: string; // string | int | long | float | double | boolean | File (optionally '?'-suffixed)
  label?: string;
  doc?: string;
  default?: unknown;
}

/** OGC job statuses (Part 1, Table 6). */
export type JobStatus = 'accepted' | 'running' | 'successful' | 'failed' | 'dismissed';

/** Lifecycle timestamps = the Eq. 3.1 measurement instrument (QA6). */
export interface JobRecord {
  jobId: string;
  processId: string;
  /** Caller identity (JWT sub / client_id) — job metadata is per owner (FR8). */
  owner?: string;
  status: JobStatus;
  created: string;
  inputs?: Record<string, unknown>;
  taskArn?: string;
  outputPrefix?: string;
  tSubmit?: string;
  tDequeue?: string;
  tTaskStart?: string;
  tTaskCreated?: string;
  tPullStart?: string;
  tPullEnd?: string;
  tProcStart?: string;
  tProcEnd?: string;
  tTaskStopped?: string;
  tPersist?: string;
  taskCpu?: string;
  taskMemory?: string;
  outputs?: Record<string, unknown>;
  failureCode?: string;
  /** Human-readable failure reason (worker's error.json, or the function error), served as statusInfo.message. */
  failureMessage?: string;
  /**
   * Internal execution record of a synchronous execution: kept for audit and measurement, but not an
   * OGC job (Permission 7 not taken), so never listed or served by /jobs.
   */
  internal?: boolean;
}
