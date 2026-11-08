import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { toProcessDescription, toProcessSummary } from './cwl.js';
import { getProcess, listProcesses, putJob } from './registry.js';
import type { JobRecord } from './types.js';

const CONF_BASE = 'http://www.opengis.net/spec/ogcapi-processes-1/1.0/conf';
// Declared classes grow with the phases: job-list + dismiss arrive in Phase 2.
const CONFORMS_TO = [
  `${CONF_BASE}/core`,
  `${CONF_BASE}/ogc-process-description`,
  `${CONF_BASE}/json`,
  `${CONF_BASE}/oas30`,
];

const lambda = new LambdaClient({});

const NO_SUCH_PROCESS = 'http://www.opengis.net/def/exceptions/ogcapi-processes-1/1.0/no-such-process';

const executeBodySchema = {
  type: 'object',
  properties: { inputs: { type: 'object' }, outputs: { type: 'object' } },
  required: ['inputs'],
  additionalProperties: true,
} as const;

export function buildApp(): FastifyInstance {
  const app = Fastify({ logger: true });

  const base = (req: { protocol: string; hostname: string }) => `https://${req.hostname}`;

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

  app.get('/api', async () => openapiDocument());

  app.get('/processes', async (req) => {
    const records = await listProcesses();
    return {
      processes: records.map((r) => toProcessSummary(r, base(req))),
      links: [{ href: `${base(req)}/processes`, rel: 'self', type: 'application/json' }],
    };
  });

  app.get<{ Params: { processId: string } }>('/processes/:processId', async (req, reply) => {
    const rec = await getProcess(req.params.processId);
    if (!rec) {
      return reply.code(404).send({ type: NO_SUCH_PROCESS, detail: req.params.processId });
    }
    return toProcessDescription(rec, base(req));
  });

  app.post<{ Params: { processId: string }; Body: { inputs: Record<string, unknown> } }>(
    '/processes/:processId/execution',
    { schema: { body: executeBodySchema } },
    async (req, reply) => {
      const rec = await getProcess(req.params.processId);
      if (!rec) {
        return reply.code(404).send({ type: NO_SUCH_PROCESS, detail: req.params.processId });
      }
      // Phase 1: sync fast path only, FaaS-class processes (eligibility gating, Ch. 3.6).
      if (rec.substrate !== 'lambda' || !rec.lambdaFunction) {
        return reply.code(501).send({ detail: 'async execution arrives in Phase 2; this process is not sync-eligible' });
      }

      const jobId = randomUUID();
      const tSubmit = new Date().toISOString();
      const tProcStart = new Date().toISOString();
      const invoke = await lambda.send(
        new InvokeCommand({
          FunctionName: rec.lambdaFunction,
          Payload: Buffer.from(JSON.stringify({ jobId, processId: rec.processId, inputs: req.body.inputs })),
        }),
      );
      const tProcEnd = new Date().toISOString();

      const payload = invoke.Payload ? JSON.parse(Buffer.from(invoke.Payload).toString()) : {};
      const failed = invoke.FunctionError !== undefined;

      const job: JobRecord = {
        jobId,
        processId: rec.processId,
        status: failed ? 'failed' : 'successful',
        created: tSubmit,
        tSubmit,
        tProcStart,
        tProcEnd,
        tPersist: new Date().toISOString(),
        outputs: failed ? undefined : payload.outputs,
        failureCode: failed ? 'user:function-error' : undefined,
      };
      await putJob(job);

      if (failed) {
        return reply.code(500).send({ detail: 'process execution failed', jobId });
      }
      reply.header('Link', `</jobs/${jobId}>; rel="monitor"`);
      return payload.outputs;
    },
  );

  return app;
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
