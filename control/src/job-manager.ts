// Job manager: SQS consumer -> RunTask (Ch. 4.5). Idempotent launch keyed on job state (Ch. 3.6).
// Data access is granted per job via STS session policies, not via the task role (Ch. 3.8, ADR-0003).
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ECSClient, RunTaskCommand, type RunTaskCommandOutput } from '@aws-sdk/client-ecs';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { ChangeMessageVisibilityCommand, SQSClient } from '@aws-sdk/client-sqs';
import { releaseSlot, SLOTS_KEY } from './slots.js';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const ecs = new ECSClient({});
const sts = new STSClient({});
const sqs = new SQSClient({});

const {
  JOBS_TABLE = '',
  PROCESSES_TABLE = '',
  CLUSTER_ARN = '',
  TASKDEF_ARN = '',
  CONTAINER_NAME = 'worker',
  SUBNET_IDS = '',
  SECURITY_GROUP_ID = '',
  DATA_BUCKET = '',
  RESULTS_BUCKET = '',
  WORKER_DATA_ROLE_ARN = '',
  MAX_CONCURRENT = '10',
  QUEUE_URL = '',
  CAP_RETRY_SECONDS = '10',
} = process.env;

/** Atomically take one of MAX_CONCURRENT execution slots; false when the cap is reached. */
async function acquireSlot(): Promise<boolean> {
  try {
    await doc.send(
      new UpdateCommand({
        TableName: JOBS_TABLE,
        Key: { jobId: SLOTS_KEY },
        UpdateExpression: 'ADD running :one',
        ConditionExpression: 'attribute_not_exists(running) OR running < :cap',
        ExpressionAttributeValues: { ':one': 1, ':cap': Number(MAX_CONCURRENT) },
      }),
    );
    return true;
  } catch (e) {
    if ((e as Error).name === 'ConditionalCheckFailedException') return false;
    throw e;
  }
}

/** Least-privilege session policy: read staged data, write ONLY this job's output prefix (QA4). */
function jobSessionPolicy(jobId: string): string {
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Action: ['s3:GetObject'],
        Resource: [`arn:aws:s3:::${DATA_BUCKET}/*`],
      },
      {
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:AbortMultipartUpload'],
        Resource: [`arn:aws:s3:::${RESULTS_BUCKET}/jobs/${jobId}/*`],
      },
    ],
  });
}

async function launchTask(
  jobId: string,
  taskDefArn: string,
  inputJson: string,
  outputPrefix: string,
  sleepSeconds: string,
): Promise<RunTaskCommandOutput> {
  // Job-scoped, time-limited credentials (Ch. 3.8): env credentials outrank the (empty) task role.
  const assumed = await sts.send(
    new AssumeRoleCommand({
      RoleArn: WORKER_DATA_ROLE_ARN,
      RoleSessionName: `job-${jobId.slice(0, 28)}`,
      DurationSeconds: 3600,
      Policy: jobSessionPolicy(jobId),
    }),
  );
  const c = assumed.Credentials!;

  return ecs.send(
    new RunTaskCommand({
      cluster: CLUSTER_ARN,
      taskDefinition: taskDefArn,
      launchType: 'FARGATE',
      startedBy: jobId, // 36-char UUID fits; completion handler correlates on this
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: SUBNET_IDS.split(','),
          securityGroups: [SECURITY_GROUP_ID],
          assignPublicIp: 'ENABLED', // public subnets, no NAT (cost guard, Ch. 4.2)
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: CONTAINER_NAME,
            environment: [
              { name: 'JOB_ID', value: jobId },
              { name: 'INPUT_JSON', value: inputJson },
              { name: 'OUTPUT_PREFIX', value: outputPrefix },
              { name: 'SLEEP_SECONDS', value: sleepSeconds },
              { name: 'AWS_ACCESS_KEY_ID', value: c.AccessKeyId! },
              { name: 'AWS_SECRET_ACCESS_KEY', value: c.SecretAccessKey! },
              { name: 'AWS_SESSION_TOKEN', value: c.SessionToken! },
              { name: 'AWS_REGION', value: process.env.AWS_REGION ?? 'eu-north-1' },
              { name: 'AWS_DEFAULT_REGION', value: process.env.AWS_REGION ?? 'eu-north-1' },
            ],
          },
        ],
      },
    }),
  );
}

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
  for (const record of event.Records) {
    const { jobId } = JSON.parse(record.body) as { jobId: string };
    const tDequeue = new Date().toISOString();

    const job = (await doc.send(new GetCommand({ TableName: JOBS_TABLE, Key: { jobId } }))).Item;
    if (!job || job.status !== 'accepted') {
      console.log(`skip ${jobId}: status=${job?.status ?? 'missing'} (idempotent-launch guard)`);
      continue;
    }

    // Concurrency cap (QA2/H3 operating region): over-cap messages are retried after a short delay.
    if (!(await acquireSlot())) {
      await sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: QUEUE_URL,
          ReceiptHandle: record.receiptHandle,
          VisibilityTimeout: Number(CAP_RETRY_SECONDS),
        }),
      );
      batchItemFailures.push({ itemIdentifier: record.messageId });
      continue;
    }

    const outputPrefix = `s3://${RESULTS_BUCKET}/jobs/${jobId}`;
    const sleepSeconds = String((job.inputs as Record<string, unknown> | undefined)?.['sleepSeconds'] ?? 0);

    // Per-process task definition from the registry (digest-pinned at deploy); env fallback for seeded records.
    const proc = (await doc.send(new GetCommand({ TableName: PROCESSES_TABLE, Key: { processId: job.processId } }))).Item;
    const taskDefArn = (proc?.taskDefArn as string | undefined) ?? TASKDEF_ARN;

    let run: RunTaskCommandOutput;
    try {
      run = await launchTask(jobId, taskDefArn, JSON.stringify(job.inputs ?? {}), outputPrefix, sleepSeconds);
    } catch (e) {
      await releaseSlot(doc, JOBS_TABLE);
      throw e;
    }

    const task = run.tasks?.[0];
    if (!task?.taskArn) {
      await releaseSlot(doc, JOBS_TABLE);
      const reason = run.failures?.map((f) => `${f.reason}:${f.detail ?? ''}`).join(',') ?? 'unknown';
      await doc.send(
        new UpdateCommand({
          TableName: JOBS_TABLE,
          Key: { jobId },
          UpdateExpression: 'SET #s = :f, failureCode = :c, tPersist = :t',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':f': 'failed', ':c': `platform:run-task:${reason}`, ':t': new Date().toISOString() },
        }),
      );
      continue;
    }

    await doc.send(
      new UpdateCommand({
        TableName: JOBS_TABLE,
        Key: { jobId },
        ConditionExpression: '#s = :accepted',
        UpdateExpression: 'SET #s = :running, tDequeue = :td, tTaskStart = :tt, taskArn = :arn, outputPrefix = :op',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':accepted': 'accepted',
          ':running': 'running',
          ':td': tDequeue,
          ':tt': new Date().toISOString(),
          ':arn': task.taskArn,
          ':op': outputPrefix,
        },
      }),
    );
  }
  return { batchItemFailures };
};
