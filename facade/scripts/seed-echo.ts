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

const fargateRecord: ProcessRecord = {
  processId: 'echo-fargate',
  version: '1.0.0',
  substrate: 'fargate',
  imageDigest: 'asset:echo-container', // Phase 3 replaces with real digest pinning via DRU
  owner: 'seed',
  createdAt: new Date().toISOString(),
  descriptor: {
    cwlVersion: 'v1.2',
    class: 'Workflow',
    id: 'echo-fargate',
    label: 'Echo (container, async)',
    doc: 'Container-class echo exercising the full async plane: queue, RunTask, completion, results.',
    inputs: {
      message: { type: 'string', label: 'Message' },
      sleepSeconds: { type: 'int?', label: 'Simulated work duration', default: 0 },
    },
    outputs: {
      result: { type: 'File', label: 'Result JSON on object storage' },
    },
    hints: {
      'geoproc:substrate': 'fargate',
      ResourceRequirement: { coresMin: 0.25, ramMin: 512 },
    },
  },
};

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
Promise.all([
  doc.send(new PutCommand({ TableName: table, Item: record })),
  doc.send(new PutCommand({ TableName: table, Item: fargateRecord })),
])
  .then(() => console.log(`seeded 'echo' (lambda: ${fnName}) and 'echo-fargate' -> ${table}`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
