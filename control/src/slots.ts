// Execution-slot counter for the per-tenant concurrency cap (Ch. 3.6): one item in the jobs table.
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

/** Never a UUID, so it cannot collide with a job and is never owned by a caller. */
export const SLOTS_KEY = '#slots';

const ignoreConditionFailure = (e: Error) => {
  if (e.name !== 'ConditionalCheckFailedException') throw e;
};

export async function releaseSlot(doc: DynamoDBDocumentClient, table: string): Promise<void> {
  await doc
    .send(
      new UpdateCommand({
        TableName: table,
        Key: { jobId: SLOTS_KEY },
        UpdateExpression: 'ADD running :minus',
        ConditionExpression: 'running > :zero',
        ExpressionAttributeValues: { ':minus': -1, ':zero': 0 },
      }),
    )
    .catch(ignoreConditionFailure);
}

/** Release the slot held by a launched job exactly once (ECS events are delivered at least once). */
export async function releaseJobSlotOnce(doc: DynamoDBDocumentClient, table: string, jobId: string): Promise<void> {
  try {
    await doc.send(
      new UpdateCommand({
        TableName: table,
        Key: { jobId },
        UpdateExpression: 'SET slotReleased = :t',
        ConditionExpression: 'attribute_exists(taskArn) AND attribute_not_exists(slotReleased)',
        ExpressionAttributeValues: { ':t': true },
      }),
    );
  } catch (e) {
    ignoreConditionFailure(e as Error);
    return;
  }
  await releaseSlot(doc, table);
}
