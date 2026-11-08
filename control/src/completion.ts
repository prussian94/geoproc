// Completion detector: EventBridge ECS task-state (STOPPED) -> terminal job state + QA6 timestamps (Ch. 4.5).
import type { EventBridgeEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const s3 = new S3Client({});

const { JOBS_TABLE = '', RESULTS_BUCKET = '' } = process.env;

interface EcsTaskDetail {
  taskArn: string;
  startedBy?: string;
  lastStatus: string;
  stopCode?: string;
  stoppedReason?: string;
  startedAt?: string;
  stoppedAt?: string;
  containers?: { name: string; exitCode?: number }[];
}

export const handler = async (event: EventBridgeEvent<'ECS Task State Change', EcsTaskDetail>): Promise<void> => {
  const d = event.detail;
  if (d.lastStatus !== 'STOPPED') return;

  const jobId = d.startedBy;
  if (!jobId || jobId.length !== 36) return; // not one of ours

  const job = (await doc.send(new GetCommand({ TableName: JOBS_TABLE, Key: { jobId } }))).Item;
  if (!job) return;
  if (job.status === 'dismissed') return; // dismissal wins; don't overwrite

  const exitCode = d.containers?.[0]?.exitCode;
  const userFailure = exitCode !== undefined && exitCode !== 0;
  const platformFailure = exitCode === undefined; // task died before the container ran (image pull, capacity...)
  const failed = userFailure || platformFailure;

  // Failure taxonomy (Ch. 4.5): user:* billed/reported to user; platform:* surfaced as platform fault.
  const failureCode = userFailure
    ? `user:exit-${exitCode}`
    : platformFailure
      ? `platform:${d.stopCode ?? 'unknown'}:${d.stoppedReason ?? ''}`
      : undefined;

  let outputs: Record<string, unknown> | undefined;
  if (!failed) {
    const prefix = `jobs/${jobId}/`;
    const listed = await s3.send(new ListObjectsV2Command({ Bucket: RESULTS_BUCKET, Prefix: prefix }));
    outputs = Object.fromEntries(
      (listed.Contents ?? []).map((o) => {
        const name = o.Key!.slice(prefix.length).replace(/\.[^.]+$/, '') || 'result';
        return [name, { href: `s3://${RESULTS_BUCKET}/${o.Key}` }];
      }),
    );
  }

  await doc.send(
    new UpdateCommand({
      TableName: JOBS_TABLE,
      Key: { jobId },
      ConditionExpression: '#s = :running',
      UpdateExpression:
        'SET #s = :terminal, tProcStart = :ps, tProcEnd = :pe, tPersist = :tp' +
        (outputs ? ', outputs = :out' : '') +
        (failureCode ? ', failureCode = :fc' : ''),
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':running': 'running',
        ':terminal': failed ? 'failed' : 'successful',
        ':ps': d.startedAt ?? '',
        ':pe': d.stoppedAt ?? '',
        ':tp': new Date().toISOString(),
        ...(outputs ? { ':out': outputs } : {}),
        ...(failureCode ? { ':fc': failureCode } : {}),
      },
    }),
  ).catch((e: Error) => {
    if (e.name === 'ConditionalCheckFailedException') {
      console.log(`job ${jobId} not in running state; terminal update skipped`);
      return;
    }
    throw e;
  });
};
