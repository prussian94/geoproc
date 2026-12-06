import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { ECSClient, StopTaskCommand } from '@aws-sdk/client-ecs';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { toProcessDescription, toProcessSummary } from './cwl.js';
import { registerDruRoutes, claimsOf } from './dru.js';
import { registerUploadRoutes } from './uploads.js';
import { getJob, getProcess, listJobs, listProcesses, markDismissed, markRunning, putJob } from './registry.js';
import type { CwlDescriptor, JobRecord } from './types.js';

const CONF_BASE = 'http://www.opengis.net/spec/ogcapi-processes-1/1.0/conf';
const CONF_BASE_P2 = 'http://www.opengis.net/spec/ogcapi-processes-2/1.0/conf';
const CONFORMS_TO = [
  `${CONF_BASE}/core`,
  `${CONF_BASE}/ogc-process-description`,
  `${CONF_BASE}/json`,
  `${CONF_BASE}/oas30`,
  `${CONF_BASE}/job-list`,
  `${CONF_BASE}/dismiss`,
  `${CONF_BASE_P2}/deploy-replace-undeploy`, // Part 2 DRAFT: URI subject to change before standardization
];

const lambda = new LambdaClient({});
const sqs = new SQSClient({});
const ecs = new ECSClient({});
const s3 = new S3Client({});

const { QUEUE_URL = '', CLUSTER_ARN = '' } = process.env;

const NO_SUCH_PROCESS = 'http://www.opengis.net/def/exceptions/ogcapi-processes-1/1.0/no-such-process';

const executeBodySchema = {
  type: 'object',
  properties: {
    inputs: { type: 'object' },
    outputs: { type: 'object' },
    response: { type: 'string', enum: ['raw', 'document'] },
  },
  required: ['inputs'],
  additionalProperties: true,
} as const;

export function buildApp(): FastifyInstance {
  const app = Fastify({ logger: true });

  // Request-validation and body-parse errors become OGC exceptions (exception.yaml requires `type`).
  // Registered before any route: Fastify binds each route to the handler in place when it is created.
  app.setErrorHandler((error: { statusCode?: number; validation?: unknown; message: string }, _req, reply) => {
    if (error.validation || error.statusCode === 400) {
      return reply.code(400).send({ type: INVALID_PARAMETER, title: 'Invalid request', detail: error.message });
    }
    throw error; // anything else: Fastify's default handler
  });

  // Behind API Gateway the public origin is always https on 443. PUBLIC_BASE_URL overrides it for the
  // local ETS subject (scripts/run-ets.ps1), which serves plain http on another port; unset in AWS.
  const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, '');
  const base = (req: { protocol: string; hostname: string }) => PUBLIC_BASE_URL ?? `https://${req.hostname}`;

  app.get('/', async (req) => ({
    title: 'geoproc-cloud',
    description: 'Customized geospatial analysis services — OGC API Processes Part 1+2 prototype',
    links: [
      { href: `${base(req)}/`, rel: 'self', type: 'application/json' },
      { href: `${base(req)}/api`, rel: 'service-desc', type: 'application/vnd.oai.openapi+json;version=3.0' },
      { href: `${base(req)}/conformance`, rel: 'http://www.opengis.net/def/rel/ogc/1.0/conformance', type: 'application/json' },
      { href: `${base(req)}/processes`, rel: 'http://www.opengis.net/def/rel/ogc/1.0/processes', type: 'application/json' },
    ],
  }));

  app.get('/conformance', async () => ({ conformsTo: CONFORMS_TO }));

  // The public $default API route also catches OPTIONS, so API Gateway's built-in preflight never runs.
  app.route({
    method: 'OPTIONS',
    url: '/*',
    handler: async (_req, reply) =>
      reply
        .code(204)
        .header('Access-Control-Allow-Origin', '*')
        .header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
        .header('Access-Control-Allow-Headers', 'authorization,content-type')
        .header('Access-Control-Max-Age', '3600')
        .send(),
  });

  app.get('/api', async () => openapiDocument());

  app.get<{ Querystring: { limit?: string } }>('/processes', async (req) => {
    const records = await listProcesses();
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit ?? '', 10) || 10000, 1), 10000);
    return {
      processes: records.slice(0, limit).map((r) => toProcessSummary(r, base(req))),
      links: [{ href: `${base(req)}/processes`, rel: 'self', type: 'application/json' }],
    };
  });

  app.get<{ Params: { processId: string } }>('/processes/:processId', async (req, reply) => {
    const rec = await getProcess(req.params.processId);
    if (!rec || rec.status === 'retired') {
      return reply.code(404).send({ type: NO_SUCH_PROCESS, detail: req.params.processId });
    }
    return toProcessDescription(rec, base(req));
  });

  registerDruRoutes(app);
  registerUploadRoutes(app);

  app.post<{
    Params: { processId: string };
    Body: { inputs: Record<string, unknown>; outputs?: Record<string, unknown>; response?: 'raw' | 'document' };
  }>(
    '/processes/:processId/execution',
    { schema: { body: executeBodySchema } },
    async (req, reply) => {
      const rec = await getProcess(req.params.processId);
      if (!rec || rec.status === 'retired') {
        return reply.code(404).send({ type: NO_SUCH_PROCESS, detail: req.params.processId });
      }
      const resolved = resolveInputs(rec.descriptor, req.body.inputs);
      if ('error' in resolved) return reply.code(400).send({ type: INVALID_PARAMETER, detail: resolved.error });
      const owner = callerOf(req);

      // OGC execution mode: FaaS-class processes run sync unless the client sends Prefer: respond-async.
      const prefersAsync = /\brespond-async\b/i.test(String(req.headers['prefer'] ?? ''));

      // Async FaaS path: Event invocation; Lambda destinations deliver the outcome to the faas-completion
      // function, which writes the terminal state (ADR-0005 item 12). No queue, no execution slot.
      if (rec.substrate === 'lambda' && rec.lambdaFunction && prefersAsync) {
        const jobId = randomUUID();
        const tSubmit = new Date().toISOString();
        const job: JobRecord = {
          jobId,
          processId: rec.processId,
          owner,
          status: 'accepted',
          created: tSubmit,
          tSubmit,
          inputs: resolved.inputs,
        };
        await putJob(job); // before the invoke: the completion record may arrive within milliseconds
        try {
          await lambda.send(
            new InvokeCommand({
              FunctionName: rec.lambdaFunction,
              InvocationType: 'Event',
              Payload: Buffer.from(JSON.stringify({ jobId, processId: rec.processId, inputs: resolved.inputs })),
            }),
          );
        } catch (e) {
          await putJob({ ...job, status: 'failed', failureCode: 'platform:async-invoke', tPersist: new Date().toISOString() });
          throw e;
        }
        const tProcStart = new Date().toISOString();
        const current = (await markRunning(jobId, tProcStart)) ? { ...job, status: 'running' as const, tProcStart } : await getJob(jobId);
        reply.header('Location', `${base(req)}/jobs/${jobId}`);
        reply.header('Preference-Applied', 'respond-async');
        return reply.code(201).send(statusInfo(current ?? job, base(req)));
      }

      // Sync fast path: FaaS-class processes only (eligibility gating, Ch. 3.6). No OGC job is created
      // (Permission 7 not taken): the response carries the results, and the execution record below is
      // internal (audit + measurement), never listed or served by /jobs.
      if (rec.substrate === 'lambda' && rec.lambdaFunction) {
        const selected = selectOutputs(Object.keys(rec.descriptor.outputs ?? {}), req.body.outputs);
        if ('error' in selected) return reply.code(400).send({ type: INVALID_PARAMETER, detail: selected.error });
        const jobId = randomUUID();
        const tSubmit = new Date().toISOString();
        const tProcStart = new Date().toISOString();
        const invoke = await lambda.send(
          new InvokeCommand({
            FunctionName: rec.lambdaFunction,
            Payload: Buffer.from(JSON.stringify({ jobId, processId: rec.processId, inputs: resolved.inputs })),
          }),
        );
        const tProcEnd = new Date().toISOString();

        const payload = invoke.Payload ? JSON.parse(Buffer.from(invoke.Payload).toString()) : {};
        const failed = invoke.FunctionError !== undefined;

        const job: JobRecord = {
          jobId,
          processId: rec.processId,
          owner,
          status: failed ? 'failed' : 'successful',
          created: tSubmit,
          tSubmit,
          tProcStart,
          tProcEnd,
          tPersist: new Date().toISOString(),
          outputs: failed ? undefined : payload.outputs,
          failureCode: failed ? 'user:function-error' : undefined,
          internal: true,
        };
        await putJob(job);

        if (failed) {
          return reply.code(500).send({ type: EXECUTION_FAILED, detail: 'process execution failed' });
        }
        // Only the requested (declared) outputs, object-store hrefs presigned (Requirement 27).
        const produced = (payload.outputs ?? {}) as Record<string, unknown>;
        const values: Record<string, unknown> = {};
        for (const id of selected.ids) values[id] = await presign(produced[id] ?? null);

        // response=document: results document (Requirement 32). Default response=raw (execute.yaml):
        // one output -> the value itself (Requirement 28); several -> multipart/related (Requirement 29).
        if (req.body.response === 'document') return reply.type('application/json').send(values);
        if (selected.ids.length === 1) {
          const part = rawPart(values[selected.ids[0]!]);
          return reply.type(part.contentType).send(part.body);
        }
        const boundary = `geoproc-${randomUUID()}`;
        const parts = selected.ids.map((id) => ({ id, ...rawPart(values[id]) }));
        const body =
          parts.map((p) => `--${boundary}\r\nContent-ID: <${p.id}>\r\nContent-Type: ${p.contentType}\r\n\r\n${p.body}\r\n`).join('') +
          `--${boundary}--\r\n`;
        return reply.type(`multipart/related; boundary="${boundary}"; type="${parts[0]!.contentType.split(';')[0]}"`).send(body);
      }

      // Async path: queue-dispatched container execution (Ch. 3.6, DR3).
      const jobId = randomUUID();
      const tSubmit = new Date().toISOString();
      const job: JobRecord = {
        jobId,
        processId: rec.processId,
        owner,
        status: 'accepted',
        created: tSubmit,
        tSubmit,
        inputs: resolved.inputs,
      };
      await putJob(job);
      await sqs.send(new SendMessageCommand({ QueueUrl: QUEUE_URL, MessageBody: JSON.stringify({ jobId }) }));

      reply.header('Location', `${base(req)}/jobs/${jobId}`);
      return reply.code(201).send(statusInfo(job, base(req)));
    },
  );

  // Job metadata is per caller (FR8): other users' jobs are indistinguishable from nonexistent ones.
  const ownJob = async (req: FastifyRequest<{ Params: { jobId: string } }>) => {
    const job = await getJob(req.params.jobId);
    return job && job.owner === callerOf(req) && !job.internal ? job : undefined;
  };

  app.get<{ Querystring: { limit?: string } }>('/jobs', async (req) => {
    const caller = callerOf(req);
    const jobs = (await listJobs(caller)).filter((j) => j.owner === caller && !j.internal);
    jobs.sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''));
    // OGC job-list `limit` (1..10000), newest first; same bounds as /processes.
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit ?? '', 10) || 10000, 1), 10000);
    return {
      jobs: jobs.slice(0, limit).map((j) => statusInfo(j, base(req))),
      links: [{ href: `${base(req)}/jobs`, rel: 'self', type: 'application/json' }],
    };
  });

  app.get<{ Params: { jobId: string } }>('/jobs/:jobId', async (req, reply) => {
    const job = await ownJob(req);
    if (!job) return reply.code(404).send({ type: NO_SUCH_JOB, detail: req.params.jobId });
    return statusInfo(job, base(req));
  });

  app.get<{ Params: { jobId: string } }>('/jobs/:jobId/results', async (req, reply) => {
    const job = await ownJob(req);
    if (!job) return reply.code(404).send({ type: NO_SUCH_JOB, detail: req.params.jobId });
    if (job.status !== 'successful') {
      return reply.code(404).send({ type: RESULTS_NOT_READY, detail: `job status: ${job.status}` });
    }
    const presigned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(job.outputs ?? {})) presigned[key] = await presign(value);
    return presigned;
  });

  app.delete<{ Params: { jobId: string } }>('/jobs/:jobId', async (req, reply) => {
    const job = await ownJob(req);
    if (!job) return reply.code(404).send({ type: NO_SUCH_JOB, detail: req.params.jobId });
    if (job.status !== 'accepted' && job.status !== 'running') {
      return reply.code(400).send({ detail: `job is ${job.status}; only accepted/running jobs can be dismissed` });
    }
    if (job.taskArn) {
      await ecs.send(new StopTaskCommand({ cluster: CLUSTER_ARN, task: job.taskArn, reason: 'dismissed via OGC API' }));
    }
    await markDismissed(job.jobId);
    const updated = await getJob(job.jobId);
    return statusInfo(updated!, base(req));
  });

  return app;
}

const NO_SUCH_JOB = 'http://www.opengis.net/def/exceptions/ogcapi-processes-1/1.0/no-such-job';
// OGC defines no URI for execution failure; exception.yaml only requires a 'type'.
const EXECUTION_FAILED = 'urn:geoproc:exception:execution-failed';
const INVALID_PARAMETER = 'http://www.opengis.net/def/exceptions/ogcapi-processes-1/1.0/invalid-parameter-value';

/** S3 hrefs -> short-lived presigned URLs (Ch. 3.7): clients never touch object-store credentials. */
async function presign(value: unknown): Promise<unknown> {
  const v = value as { href?: unknown; type?: string } | null;
  if (v && typeof v === 'object' && typeof v.href === 'string' && v.href.startsWith('s3://')) {
    const [, , bucket, ...keyParts] = v.href.split('/');
    const href = await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: keyParts.join('/') }), {
      expiresIn: 900,
    });
    return { href, type: v.type };
  }
  return value;
}

/** Raw encoding of one output value: strings as text, everything else (numbers, links, objects) as JSON. */
function rawPart(value: unknown): { contentType: string; body: string } {
  return typeof value === 'string'
    ? { contentType: 'text/plain; charset=utf-8', body: value }
    : { contentType: 'application/json', body: JSON.stringify(value) };
}

/** Requested output ids; omitted or empty `outputs` means all declared outputs (Requirement 27). */
function selectOutputs(declared: string[], requested?: Record<string, unknown>): { ids: string[] } | { error: string } {
  const ids = requested && Object.keys(requested).length > 0 ? Object.keys(requested) : declared;
  const unknown = ids.filter((id) => !declared.includes(id));
  return unknown.length > 0 ? { error: `unknown output(s): ${unknown.join(', ')}` } : { ids };
}

function callerOf(req: FastifyRequest): string {
  const c = claimsOf(req);
  return c['sub'] ?? c['client_id'] ?? 'anonymous';
}

/** Apply descriptor defaults, reject unknown or missing-required inputs (OGC invalid-parameter-value). */
function resolveInputs(
  d: CwlDescriptor,
  given: Record<string, unknown>,
): { inputs: Record<string, unknown> } | { error: string } {
  const unknown = Object.keys(given).filter((k) => !(k in d.inputs) && k !== 'sleepSeconds');
  if (unknown.length) return { error: `unknown input(s): ${unknown.join(', ')}` };
  const inputs: Record<string, unknown> = { ...given };
  for (const [k, p] of Object.entries(d.inputs)) {
    if (inputs[k] === undefined || inputs[k] === '') {
      if (p.default !== undefined) inputs[k] = p.default;
      else if (!p.type.endsWith('?')) return { error: `missing required input: ${k}` };
    }
  }
  return { inputs };
}
const RESULTS_NOT_READY = 'http://www.opengis.net/def/exceptions/ogcapi-processes-1/1.0/result-not-ready';

/** OGC statusInfo document; exposes the QA6 timestamp chain as additional properties. */
function statusInfo(job: JobRecord, baseUrl: string) {
  return {
    jobID: job.jobId,
    processID: job.processId,
    type: 'process',
    status: job.status,
    message: job.failureMessage, // OGC statusInfo.message
    created: job.created,
    finished: job.tPersist,
    timestamps: {
      tSubmit: job.tSubmit,
      tDequeue: job.tDequeue,
      tTaskStart: job.tTaskStart,
      tTaskCreated: job.tTaskCreated,
      tPullStart: job.tPullStart,
      tPullEnd: job.tPullEnd,
      tProcStart: job.tProcStart,
      tProcEnd: job.tProcEnd,
      tTaskStopped: job.tTaskStopped,
      tPersist: job.tPersist,
    },
    taskSize: job.taskCpu ? { cpu: job.taskCpu, memory: job.taskMemory } : undefined,
    failureCode: job.failureCode,
    links: [
      { href: `${baseUrl}/jobs/${job.jobId}`, rel: 'self', type: 'application/json' },
      // In-progress jobs point clients at the status document to poll (clients match rel exactly).
      ...(job.status === 'accepted' || job.status === 'running'
        ? [{ href: `${baseUrl}/jobs/${job.jobId}`, rel: 'monitor', type: 'application/json' }]
        : []),
      ...(job.status === 'successful'
        ? [{ href: `${baseUrl}/jobs/${job.jobId}/results`, rel: 'http://www.opengis.net/def/rel/ogc/1.0/results', type: 'application/json' }]
        : []),
    ],
  };
}

/** Minimal OpenAPI 3.0 contract (oas30 conformance artifact); grows with the phases. */
function openapiDocument() {
  return {
    openapi: '3.0.3',
    info: { title: 'geoproc-cloud', version: '0.1.0', license: { name: 'Apache-2.0' } },
    paths: {
      '/': { get: { summary: 'Landing page', responses: { '200': { description: 'Links' } } } },
      '/conformance': { get: { summary: 'Conformance classes', responses: { '200': { description: 'conformsTo' } } } },
      '/processes': { get: { summary: 'Process list', responses: { '200': { description: 'Summaries' } } } },
      '/processes/{processId}': {
        get: {
          summary: 'Process description',
          parameters: [{ name: 'processId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Description' }, '404': { description: 'No such process' } },
        },
      },
      '/processes/{processId}/execution': {
        post: {
          summary: 'Execute (sync)',
          parameters: [{ name: 'processId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: executeBodySchema as unknown as Record<string, unknown> } },
          },
          responses: { '200': { description: 'Outputs' }, '404': { description: 'No such process' } },
        },
      },
    },
  };
}
