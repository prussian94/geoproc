import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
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

    // --- Execution plane: VPC (public subnets only — no NAT, cost guard) + Fargate (Ch. 3.3.1, 4.2) ---
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });

    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });

    const taskSg = new ec2.SecurityGroup(this, 'WorkerSg', { vpc, allowAllOutbound: true });

    // Phase 2: one platform task definition (echo container). Phase 3 derives task defs from registry records.
    const echoTask = new ecs.FargateTaskDefinition(this, 'EchoContainerTask', {
      cpu: 256,
      memoryLimitMiB: 512,
    });
    echoTask.addContainer('worker', {
      image: ecs.ContainerImage.fromAsset(path.join(REPO_ROOT, 'workers', 'echo-container')),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'echo-fargate' }),
      environment: { AWS_DEFAULT_REGION: this.region },
    });

    // --- Dispatch: queue-based load leveling (DR3) ---
    const dlq = new sqs.Queue(this, 'DispatchDlq', { retentionPeriod: cdk.Duration.days(14) });
    const dispatchQueue = new sqs.Queue(this, 'DispatchQueue', {
      visibilityTimeout: cdk.Duration.seconds(120),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 3 },
    });

    // --- Job manager: SQS consumer -> RunTask (idempotent launch, concurrency cap) ---
    const jobManager = new NodejsFunction(this, 'JobManager', {
      entry: path.join(REPO_ROOT, 'control', 'src', 'job-manager.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      depsLockFilePath: path.join(REPO_ROOT, 'pnpm-lock.yaml'),
      environment: {
        JOBS_TABLE: jobsTable.tableName,
        CLUSTER_ARN: cluster.clusterArn,
        TASKDEF_ARN: echoTask.taskDefinitionArn,
        CONTAINER_NAME: 'worker',
        SUBNET_IDS: vpc.publicSubnets.map((s) => s.subnetId).join(','),
        SECURITY_GROUP_ID: taskSg.securityGroupId,
        RESULTS_BUCKET: resultsBucket.bucketName,
        MAX_CONCURRENT: '10',
      },
    });
    jobManager.addEventSource(new SqsEventSource(dispatchQueue, { batchSize: 1 }));
    jobsTable.grantReadWriteData(jobManager);
    echoTask.grantRun(jobManager);

    resultsBucket.grantWrite(echoTask.taskRole); // Phase 3 narrows to job-scoped prefixes

    // --- Completion detection: event-driven, no polling (Ch. 4.5) ---
    const completion = new NodejsFunction(this, 'Completion', {
      entry: path.join(REPO_ROOT, 'control', 'src', 'completion.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      depsLockFilePath: path.join(REPO_ROOT, 'pnpm-lock.yaml'),
      environment: {
        JOBS_TABLE: jobsTable.tableName,
        RESULTS_BUCKET: resultsBucket.bucketName,
      },
    });
    jobsTable.grantReadWriteData(completion);
    resultsBucket.grantRead(completion);

    new events.Rule(this, 'TaskStoppedRule', {
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Task State Change'],
        detail: { clusterArn: [cluster.clusterArn], lastStatus: ['STOPPED'] },
      },
      targets: [new targets.LambdaFunction(completion)],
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
        QUEUE_URL: dispatchQueue.queueUrl,
        RESULTS_BUCKET: resultsBucket.bucketName,
        CLUSTER_ARN: cluster.clusterArn,
      },
    });
    processesTable.grantReadData(facadeFn);
    jobsTable.grantReadWriteData(facadeFn);
    echoFn.grantInvoke(facadeFn); // Phase 3 narrows this to registry-driven per-process grants
    dispatchQueue.grantSendMessages(facadeFn);
    resultsBucket.grantRead(facadeFn); // presigned result URLs
    facadeFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:StopTask'],
        resources: ['*'],
        conditions: { ArnEquals: { 'ecs:cluster': cluster.clusterArn } },
      }),
    );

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
    new cdk.CfnOutput(this, 'DispatchQueueUrl', { value: dispatchQueue.queueUrl });
    new cdk.CfnOutput(this, 'DlqUrl', { value: dlq.queueUrl });
  }
}
