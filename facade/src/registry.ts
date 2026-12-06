import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  type ScanCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { JobRecord, ProcessRecord } from './types.js';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const PROCESSES_TABLE = process.env.PROCESSES_TABLE ?? 'geoproc-processes';
const JOBS_TABLE = process.env.JOBS_TABLE ?? 'geoproc-jobs';

/**
 * Full table scan across all pages. A single Scan returns at most 1 MB; without following
 * LastEvaluatedKey, items beyond the first page are silently dropped (found 2026-12-05: /jobs
 * omitted the newest jobs once the jobs table outgrew one page).
 */
async function scanAll<T>(input: ScanCommandInput): Promise<T[]> {
  const items: T[] = [];
  let ExclusiveStartKey: ScanCommandInput['ExclusiveStartKey'];
  do {
    const r = await doc.send(new ScanCommand({ ...input, ExclusiveStartKey }));
    items.push(...((r.Items ?? []) as T[]));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

export async function listProcesses(): Promise<ProcessRecord[]> {
  // Scan is acceptable at catalog scale (tens of processes); registry reads are not hot-path.
  const items = await scanAll<ProcessRecord>({ TableName: PROCESSES_TABLE });
  return items.filter((p) => p.status !== 'retired');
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

export async function listJobs(owner?: string): Promise<JobRecord[]> {
  // Owner filter is applied server-side to cut transfer; pagination still walks the whole table.
  return scanAll<JobRecord>(
    owner === undefined
      ? { TableName: JOBS_TABLE }
      : {
          TableName: JOBS_TABLE,
          FilterExpression: '#o = :o',
          ExpressionAttributeNames: { '#o': 'owner' },
          ExpressionAttributeValues: { ':o': owner },
        },
  );
}

/** accepted -> running for an async FaaS job; a no-op if its completion record already arrived. */
export async function markRunning(jobId: string, tProcStart: string): Promise<boolean> {
  try {
    await doc.send(
      new UpdateCommand({
        TableName: JOBS_TABLE,
        Key: { jobId },
        ConditionExpression: '#s = :a',
        UpdateExpression: 'SET #s = :r, tProcStart = :t', // no queue on this path, so no tDequeue
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':a': 'accepted', ':r': 'running', ':t': tProcStart },
      }),
    );
    return true;
  } catch (e) {
    if ((e as Error).name === 'ConditionalCheckFailedException') return false;
    throw e;
  }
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
