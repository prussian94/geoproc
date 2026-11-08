import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as path from 'node:path';

const REPO_ROOT = path.join(__dirname, '..', '..');

export class PlatformStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // --- Control plane: registry + jobs (Ch. 3.3.1) ---
    const processesTable = new dynamodb.Table(this, 'ProcessesTable', {
      partitionKey: { name: 'processId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // prototype: no idle cost, disposable
    });
    const jobsTable = new dynamodb.Table(this, 'JobsTable', {
      partitionKey: { name: 'jobId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // --- Data plane (Ch. 3.7) ---
    const dataBucket = new s3.Bucket(this, 'DataBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true, // prototype only; both flags required or the bucket survives destroy
    });
    const resultsBucket = new s3.Bucket(this, 'ResultsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(14) }], // cost note, Ch. 4.2
    });

    // --- Image registry for container-class workers (used from Phase 3/4) ---
    const workerRepo = new ecr.Repository(this, 'WorkerRepo', {
      repositoryName: 'geoproc-workers',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
      imageScanOnPush: true, // deploy-time scan gate input (Ch. 4.4)
    });

    // --- Echo worker: FaaS-class walking-skeleton process ---
    const echoFn = new NodejsFunction(this, 'EchoWorker', {
      entry: path.join(REPO_ROOT, 'workers', 'echo', 'handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 128,
      timeout: cdk.Duration.seconds(10),
      depsLockFilePath: path.join(REPO_ROOT, 'pnpm-lock.yaml'),
    });

    // --- Facade: stateless, Lambda-hosted (Ch. 4.2 mode a) ---
    const facadeFn = new NodejsFunction(this, 'Facade', {
      entry: path.join(REPO_ROOT, 'facade', 'src', 'lambda.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 512,
      timeout: cdk.Duration.seconds(29), // API GW integration ceiling
      depsLockFilePath: path.join(REPO_ROOT, 'pnpm-lock.yaml'),
      environment: {
        PROCESSES_TABLE: processesTable.tableName,
        JOBS_TABLE: jobsTable.tableName,
      },
    });
    processesTable.grantReadData(facadeFn);
    jobsTable.grantReadWriteData(facadeFn);
    echoFn.grantInvoke(facadeFn); // Phase 3 narrows this to registry-driven per-process grants

    const api = new apigwv2.HttpApi(this, 'Api', {
      defaultIntegration: new HttpLambdaIntegration('FacadeIntegration', facadeFn),
    });

    new cdk.CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new cdk.CfnOutput(this, 'ProcessesTableName', { value: processesTable.tableName });
    new cdk.CfnOutput(this, 'JobsTableName', { value: jobsTable.tableName });
    new cdk.CfnOutput(this, 'EchoFunctionName', { value: echoFn.functionName });
    new cdk.CfnOutput(this, 'DataBucketName', { value: dataBucket.bucketName });
    new cdk.CfnOutput(this, 'ResultsBucketName', { value: resultsBucket.bucketName });
    new cdk.CfnOutput(this, 'WorkerRepoUri', { value: workerRepo.repositoryUri });
  }
}
