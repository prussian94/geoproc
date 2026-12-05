import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { JobRecord, ProcessRecord } from './types.js';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const PROCESSES_TABLE = process.env.PROCESSES_TABLE ?? 'geoproc-processes';
const JOBS_TABLE = process.env.JOBS_TABLE ?? 'geoproc-jobs';

export async function listProcesses(): Promise<ProcessRecord[]> {
  // Scan is acceptable at catalog scale (tens of processes); registry reads are not hot-path.
  const r = await doc.send(new ScanCommand({ TableName: PROCESSES_TABLE }));
  return ((r.Items ?? []) as ProcessRecord[]).filter((p) => p.status !== 'retired');
}

export async function getProcess(processId: string): Promise<ProcessRecord | undefined> {
  const r = await doc.send(new GetCommand({ TableName: PROCESSES_TABLE, Key: { processId } }));
  const rec = r.Item as ProcessRecord | undefined;
  return rec && rec.status !== 'retired' ? rec : rec; // retired records returned for DRU conflict checks; callers filter
}

export async function putProcess(rec: ProcessRecord): Promise<void> {
  await doc.send(new PutCommand({ TableName: PROCESSES_TABLE, Item: rec }));
}

export async function deleteProcess(processId: string): Promise<void> {
  await doc.send(
    new UpdateCommand({
      TableName: PROCESSES_TABLE,
      Key: { processId },
      UpdateExpression: 'SET #s = :r',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':r': 'retired' },
    }),
  );
}

export async function putJob(job: JobRecord): Promise<void> {
  await doc.send(new PutCommand({ TableName: JOBS_TABLE, Item: job }));
}

export async function getJob(jobId: string): Promise<JobRecord | undefined> {
  const r = await doc.send(new GetCommand({ TableName: JOBS_TABLE, Key: { jobId } }));
  return r.Item as JobRecord | undefined;
}

export async function listJobs(): Promise<JobRecord[]> {
  const r = await doc.send(new ScanCommand({ TableName: JOBS_TABLE }));
  return (r.Items ?? []) as JobRecord[];
}

export async function markDismissed(jobId: string): Promise<void> {
  await doc.send(
    new UpdateCommand({
      TableName: JOBS_TABLE,
      Key: { jobId },
      UpdateExpression: 'SET #s = :d, tPersist = :t',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':d': 'dismissed', ':t': new Date().toISOString() },
    }),
  );
}
