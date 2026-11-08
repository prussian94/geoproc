import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { JobRecord, ProcessRecord } from './types.js';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const PROCESSES_TABLE = process.env.PROCESSES_TABLE ?? 'geoproc-processes';
const JOBS_TABLE = process.env.JOBS_TABLE ?? 'geoproc-jobs';

export async function listProcesses(): Promise<ProcessRecord[]> {
  // Scan is acceptable at catalog scale (tens of processes); registry reads are not hot-path.
  const r = await doc.send(new ScanCommand({ TableName: PROCESSES_TABLE }));
  return (r.Items ?? []) as ProcessRecord[];
}

export async function getProcess(processId: string): Promise<ProcessRecord | undefined> {
  const r = await doc.send(new GetCommand({ TableName: PROCESSES_TABLE, Key: { processId } }));
  return r.Item as ProcessRecord | undefined;
}

export async function putJob(job: JobRecord): Promise<void> {
  await doc.send(new PutCommand({ TableName: JOBS_TABLE, Item: job }));
}

export async function getJob(jobId: string): Promise<JobRecord | undefined> {
  const r = await doc.send(new GetCommand({ TableName: JOBS_TABLE, Key: { jobId } }));
  return r.Item as JobRecord | undefined;
}
