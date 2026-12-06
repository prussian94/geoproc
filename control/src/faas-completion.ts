// Completion for FaaS-class jobs executed asynchronously (OGC `Prefer: respond-async`, ADR-0005 item 12).
// The facade invokes the process function with InvocationType=Event; Lambda delivers the invocation
// record to this function (on-success and on-failure destinations). Record format:
// https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const { JOBS_TABLE = '' } = process.env;

interface InvocationRecord {
  timestamp?: string;
  requestContext?: { requestId?: string; condition?: string; approximateInvokeCount?: number };
  requestPayload?: { jobId?: string };
  responseContext?: { statusCode?: number; functionError?: string };
  responsePayload?: { outputs?: Record<string, unknown>; errorMessage?: string } | null;
}

export const handler = async (record: InvocationRecord): Promise<void> => {
  const jobId = record.requestPayload?.jobId;
  if (!jobId) {
    console.log(`no jobId in invocation record: ${JSON.stringify(record).slice(0, 500)}`);
    return;
  }
  const condition = record.requestContext?.condition ?? 'unknown';
  const functionError = record.responseContext?.functionError;
  const failed = condition !== 'Success' || functionError !== undefined;
  const tProcEnd = record.timestamp ?? new Date().toISOString();
  const tPersist = new Date().toISOString();

  const update = failed
    ? {
        UpdateExpression: 'SET #s = :f, failureCode = :c, failureMessage = :m, tProcEnd = :pe, tPersist = :t',
        ExpressionAttributeValues: {
          ':f': 'failed',
          ':c': functionError ? 'user:function-error' : `platform:async-invoke:${condition}`,
          ':m': String(record.responsePayload?.errorMessage ?? condition).slice(0, 500),
          ':pe': tProcEnd,
          ':t': tPersist,
        },
      }
    : {
        UpdateExpression: 'SET #s = :ok, outputs = :o, tProcEnd = :pe, tPersist = :t',
        ExpressionAttributeValues: {
          ':ok': 'successful',
          ':o': record.responsePayload?.outputs ?? {},
          ':pe': tProcEnd,
          ':t': tPersist,
        },
      };

  try {
    await doc.send(
      new UpdateCommand({
        TableName: JOBS_TABLE,
        Key: { jobId },
        // A dismissed job keeps its terminal state (same rule as the container completion handler).
        ConditionExpression: '#s IN (:accepted, :running)',
        ExpressionAttributeNames: { '#s': 'status' },
        ...update,
        ExpressionAttributeValues: { ...update.ExpressionAttributeValues, ':accepted': 'accepted', ':running': 'running' },
      }),
    );
    console.log(`job ${jobId}: ${failed ? `failed (${condition}, ${functionError ?? '-'})` : 'successful'}`);
  } catch (e) {
    if ((e as Error).name === 'ConditionalCheckFailedException') {
      console.log(`job ${jobId}: already terminal, record ignored`);
      return;
    }
    throw e;
  }
};
