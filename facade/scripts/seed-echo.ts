// Seeds the echo process record (Phase 1 only — Phase 3 replaces seeding with the DRU API).
// Usage: pnpm --filter facade seed:echo -- <processesTable> <echoFunctionName>
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { ProcessRecord } from '../src/types.js';

const [table, fnName] = process.argv.slice(2);
if (!table || !fnName) {
  console.error('usage: seed-echo <processesTable> <echoFunctionName>');
  process.exit(1);
}

const record: ProcessRecord = {
  processId: 'echo',
  version: '1.0.0',
  substrate: 'lambda',
  lambdaFunction: fnName,
  owner: 'seed',
  createdAt: new Date().toISOString(),
  descriptor: {
    cwlVersion: 'v1.2',
    class: 'Workflow',
    id: 'echo',
    label: 'Echo (walking skeleton)',
    doc: 'Returns the input message; verifies the sync execution path end to end.',
    inputs: {
      message: { type: 'string', label: 'Message', doc: 'Text to echo back' },
    },
    outputs: {
      echoed: { type: 'string', label: 'Echoed message' },
    },
    hints: {
      'geoproc:substrate': 'lambda',
      ResourceRequirement: { ramMin: 128 },
    },
  },
};

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
doc
  .send(new PutCommand({ TableName: table, Item: record }))
  .then(() => console.log(`seeded process '${record.processId}' -> ${table} (worker: ${fnName})`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
