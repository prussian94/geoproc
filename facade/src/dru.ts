import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DescribeImagesCommand, DescribeImageScanFindingsCommand, ECRClient } from '@aws-sdk/client-ecr';
import { ECSClient, RegisterTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { deleteProcess as retireProcess, getProcess, putProcess } from './registry.js';
import type { CwlDescriptor, ProcessRecord } from './types.js';

const ecr = new ECRClient({});
const ecs = new ECSClient({});

const {
  WORKER_REPO = 'geoproc-workers',
  WORKER_REPO_URI = '',
  EXECUTION_ROLE_ARN = '',
  WORKER_TASK_ROLE_ARN = '',
  WORKER_LOG_GROUP = '',
} = process.env;

interface DeployBody {
  cwl: CwlDescriptor;
  version?: string;
}

const deployBodySchema = {
  type: 'object',
  required: ['cwl'],
  properties: {
    version: { type: 'string' },
    cwl: {
      type: 'object',
      required: ['cwlVersion', 'class', 'id', 'inputs', 'outputs'],
      properties: {
        class: { const: 'Workflow' },
        id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,62}$' },
      },
    },
  },
} as const;

/** JWT claims injected by the API Gateway authorizer; facade never validates tokens itself. */
export function claimsOf(req: FastifyRequest): Record<string, string> {
  const event = (req as unknown as { awsLambda?: { event?: { requestContext?: { authorizer?: { jwt?: { claims?: Record<string, string> } } } } } })
    .awsLambda?.event;
  return event?.requestContext?.authorizer?.jwt?.claims ?? {};
}

/** Fargate cpu/memory from CWL ResourceRequirement hints, clamped to valid combinations. */
function fargateSize(d: CwlDescriptor): { cpu: string; memory: string } {
  const rr = (d.hints?.['ResourceRequirement'] ?? {}) as { coresMin?: number; ramMin?: number };
  const cores = rr.coresMin ?? 0.25;
  const ram = rr.ramMin ?? 512;
  if (cores <= 0.25 && ram <= 2048) return { cpu: '256', memory: String(Math.max(512, ram)) };
  if (cores <= 0.5 && ram <= 4096) return { cpu: '512', memory: String(Math.max(1024, ram)) };
  if (cores <= 1 && ram <= 8192) return { cpu: '1024', memory: String(Math.max(2048, ram)) };
  if (cores <= 2 && ram <= 16384) return { cpu: '2048', memory: String(Math.max(4096, ram)) };
  return { cpu: '4096', memory: String(Math.max(8192, Math.min(ram, 30720))) };
}

/** Deploy pipeline (Ch. 4.4): structural checks -> image policy -> digest pinning -> scan gate -> taskdef -> registry. */
async function validateAndBuildRecord(body: DeployBody, owner: string, version: string): Promise<ProcessRecord | { error: string; code: number }> {
  const d = body.cwl;

  const substrate = (d.hints?.['geoproc:substrate'] ?? 'fargate') as string;
  if (substrate !== 'fargate') {
    return { error: 'only container-class (fargate) packages are deployable via DRU in this build', code: 501 };
  }
  if (Object.keys(d.inputs ?? {}).length === 0 || Object.keys(d.outputs ?? {}).length === 0) {
    return { error: 'descriptor must declare at least one input and one output', code: 400 };
  }

  const dockerPull = (d.hints?.['DockerRequirement'] as { dockerPull?: string } | undefined)?.dockerPull;
  if (!dockerPull) return { error: 'DockerRequirement.dockerPull is required', code: 400 };

  // Image policy: platform registry only — keeps scanning and access control in-house (Ch. 4.4).
  if (!dockerPull.startsWith(`${WORKER_REPO_URI}:`)) {
    return { error: `image must reside in ${WORKER_REPO_URI}`, code: 400 };
  }
  const tag = dockerPull.slice(WORKER_REPO_URI.length + 1);

  // Digest pinning (P6): resolve the mutable tag now; all launches use the digest.
  let digest: string;
  try {
    const images = await ecr.send(new DescribeImagesCommand({ repositoryName: WORKER_REPO, imageIds: [{ imageTag: tag }] }));
    digest = images.imageDetails?.[0]?.imageDigest ?? '';
    if (!digest) return { error: `image tag '${tag}' not found in registry`, code: 400 };
  } catch {
    return { error: `image tag '${tag}' not found in registry`, code: 400 };
  }

  // Scan gate: reject on CRITICAL findings; a still-pending scan is recorded, not blocking (prototype policy).
  try {
    const scan = await ecr.send(
      new DescribeImageScanFindingsCommand({ repositoryName: WORKER_REPO, imageId: { imageDigest: digest } }),
    );
    const critical = scan.imageScanFindings?.findingSeverityCounts?.['CRITICAL'] ?? 0;
    if (critical > 0) return { error: `image scan found ${critical} CRITICAL finding(s)`, code: 400 };
  } catch {
    // scan not yet available — proceed; policy documented in thesis Ch. 4.4
  }

  const { cpu, memory } = fargateSize(d);
  const taskDef = await ecs.send(
    new RegisterTaskDefinitionCommand({
      family: `geoproc-${d.id}`,
      requiresCompatibilities: ['FARGATE'],
      networkMode: 'awsvpc',
      cpu,
      memory,
      executionRoleArn: EXECUTION_ROLE_ARN,
      taskRoleArn: WORKER_TASK_ROLE_ARN, // deliberately empty role: data access only via job-scoped injected credentials (ADR-0003)
      containerDefinitions: [
        {
          name: 'worker',
          image: `${WORKER_REPO_URI}@${digest}`,
          essential: true,
          logConfiguration: {
            logDriver: 'awslogs',
            options: {
              'awslogs-group': WORKER_LOG_GROUP,
              'awslogs-region': process.env.AWS_REGION ?? 'eu-north-1',
              'awslogs-stream-prefix': d.id,
            },
          },
        },
      ],
    }),
  );

  return {
    processId: d.id,
    version,
    substrate: 'fargate',
    imageRef: dockerPull,
    imageDigest: digest,
    taskDefArn: taskDef.taskDefinition?.taskDefinitionArn,
    owner,
    status: 'active',
    createdAt: new Date().toISOString(),
    descriptor: d,
  };
}

export function registerDruRoutes(app: FastifyInstance): void {
  app.post<{ Body: DeployBody }>('/processes', { schema: { body: deployBodySchema } }, async (req, reply) => {
    const existing = await getProcess(req.body.cwl.id);
    if (existing && existing.status !== 'retired') {
      return reply.code(409).send({ detail: `process '${req.body.cwl.id}' exists; use PUT to replace` });
    }
    const owner = claimsOf(req)['client_id'] ?? claimsOf(req)['sub'] ?? 'unknown';
    const result = await validateAndBuildRecord(req.body, owner, req.body.version ?? '1.0.0');
    if ('error' in result) return reply.code(result.code).send({ detail: result.error });
    await putProcess(result);
    reply.header('Location', `/processes/${result.processId}`);
    return reply.code(201).send({ id: result.processId, version: result.version, imageDigest: result.imageDigest });
  });

  app.put<{ Params: { processId: string }; Body: DeployBody }>(
    '/processes/:processId',
    { schema: { body: deployBodySchema } },
    async (req, reply) => {
      if (req.body.cwl.id !== req.params.processId) {
        return reply.code(400).send({ detail: 'descriptor id must match the path processId' });
      }
      const existing = await getProcess(req.params.processId);
      if (!existing || existing.status === 'retired') {
        return reply.code(404).send({ detail: 'no such process; use POST to deploy' });
      }
      const owner = claimsOf(req)['client_id'] ?? 'unknown';
      const version = req.body.version ?? bumpPatch(existing.version);
      // In-flight jobs keep running on their pinned digest — replacement cannot affect them (P6).
      const result = await validateAndBuildRecord(req.body, owner, version);
      if ('error' in result) return reply.code(result.code).send({ detail: result.error });
      await putProcess(result);
      return { id: result.processId, version: result.version, imageDigest: result.imageDigest };
    },
  );

  app.delete<{ Params: { processId: string } }>('/processes/:processId', async (req, reply) => {
    const existing = await getProcess(req.params.processId);
    if (!existing || existing.status === 'retired') {
      return reply.code(404).send({ detail: 'no such process' });
    }
    await retireProcess(req.params.processId); // soft delete: audit record retained, running jobs drain (Ch. 4.4)
    return reply.code(204).send();
  });
}

function bumpPatch(v: string): string {
  const [maj = '1', min = '0', patch = '0'] = v.split('.');
  return `${maj}.${min}.${Number(patch) + 1}`;
}
