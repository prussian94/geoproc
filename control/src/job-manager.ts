// Job manager: SQS consumer -> RunTask (Ch. 4.5). Idempotent launch keyed on job state (Ch. 3.6).
import type { SQSEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ECSClient, RunTaskCommand } from '@aws-sdk/client-ecs';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const ecs = new ECSClient({});

const {
  JOBS_TABLE = '',
  CLUSTER_ARN = '',
  TASKDEF_ARN = '',
  CONTAINER_NAME = 'worker',
  SUBNET_IDS = '',
  SECURITY_GROUP_ID = '',
  RESULTS_BUCKET = '',
  MAX_CONCURRENT = '10',
} = process.env;

export const handler = async (event: SQSEvent): Promise<void> => {
  for (const record of event.Records) {
    const { jobId } = JSON.parse(record.body) as { jobId: string };
    const tDequeue = new Date().toISOString();

    const job = (await doc.send(new GetCommand({ TableName: JOBS_TABLE, Key: { jobId } }))).Item;
    if (!job || job.status !== 'accepted') {
      console.log(`skip ${jobId}: status=${job?.status ?? 'missing'} (idempotent-launch guard)`);
      continue;
    }

    // Concurrency cap (QA2/H3 operating region). Scan is fine at prototype job volumes.
    const running = await doc.send(
      new ScanCommand({
        TableName: JOBS_TABLE,
        FilterExpression: '#s = :r',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':r': 'running' },
        Select: 'COUNT',
      }),
    );
    if ((running.Count ?? 0) >= Number(MAX_CONCURRENT)) {
      throw new Error(`concurrency cap ${MAX_CONCURRENT} reached; redeliver ${jobId}`);
    }

    const outputPrefix = `s3://${RESULTS_BUCKET}/jobs/${jobId}`;
    const sleepSeconds = String((job.inputs as Record<string, unknown> | undefined)?.['sleepSeconds'] ?? 0);

    const run = await ecs.send(
      new RunTaskCommand({
        cluster: CLUSTER_ARN,
        taskDefinition: TASKDEF_ARN,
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
                { name: 'INPUT_JSON', value: JSON.stringify(job.inputs ?? {}) },
                { name: 'OUTPUT_PREFIX', value: outputPrefix },
                { name: 'SLEEP_SECONDS', value: sleepSeconds },
              ],
            },
          ],
        },
      }),
    );

    const task = run.tasks?.[0];
    if (!task?.taskArn) {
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
};
