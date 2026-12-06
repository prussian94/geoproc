import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as fs from 'node:fs';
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
      // Browser clients fetch presigned result URLs directly (web UI map rendering).
      cors: [{ allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD], allowedOrigins: ['*'], allowedHeaders: ['*'], maxAge: 3600 }],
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

    // --- DRU execution identities (Ch. 3.8, ADR-0003) ---
    // Task role is intentionally permissionless: data access arrives only via job-scoped STS env credentials.
    const workerTaskRole = new iam.Role(this, 'WorkerTaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    const workerExecRole = new iam.Role(this, 'WorkerExecRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy')],
    });
    const workerLogGroup = new logs.LogGroup(this, 'WorkerLogs', {
      logGroupName: '/geoproc/workers',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    workerLogGroup.grantWrite(workerExecRole);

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
      // Over-cap messages are re-received every CAP_RETRY_SECONDS; only real crash loops should dead-letter.
      deadLetterQueue: { queue: dlq, maxReceiveCount: 100 },
    });

    // --- Job manager: SQS consumer -> RunTask (idempotent launch, concurrency cap, job-scoped creds) ---
    const workerDataRole = new iam.Role(this, 'WorkerDataRole', {
      assumedBy: new iam.AccountPrincipal(this.account), // narrowed below to the job manager role
      maxSessionDuration: cdk.Duration.hours(1),
    });
    dataBucket.grantRead(workerDataRole); // max envelope; per-job session policy narrows to the job prefix
    resultsBucket.grantWrite(workerDataRole);

    const jobManager = new NodejsFunction(this, 'JobManager', {
      entry: path.join(REPO_ROOT, 'control', 'src', 'job-manager.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      depsLockFilePath: path.join(REPO_ROOT, 'pnpm-lock.yaml'),
      environment: {
        JOBS_TABLE: jobsTable.tableName,
        PROCESSES_TABLE: processesTable.tableName,
        CLUSTER_ARN: cluster.clusterArn,
        TASKDEF_ARN: echoTask.taskDefinitionArn,
        CONTAINER_NAME: 'worker',
        SUBNET_IDS: vpc.publicSubnets.map((s) => s.subnetId).join(','),
        SECURITY_GROUP_ID: taskSg.securityGroupId,
        DATA_BUCKET: dataBucket.bucketName,
        RESULTS_BUCKET: resultsBucket.bucketName,
        WORKER_DATA_ROLE_ARN: workerDataRole.roleArn,
        MAX_CONCURRENT: '10',
        QUEUE_URL: dispatchQueue.queueUrl,
        CAP_RETRY_SECONDS: '10',
      },
    });
    // maxConcurrency 2: the account's Lambda concurrency (10) is shared with the facade and completion.
    jobManager.addEventSource(
      new SqsEventSource(dispatchQueue, { batchSize: 1, reportBatchItemFailures: true, maxConcurrency: 2 }),
    );
    jobsTable.grantReadWriteData(jobManager);
    processesTable.grantReadData(jobManager);
    echoTask.grantRun(jobManager);
    jobManager.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [workerDataRole.roleArn] }),
    );
    workerDataRole.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        principals: [new iam.ArnPrincipal(jobManager.role!.roleArn)],
      }),
    );
    // DRU-registered task definitions (family geoproc-*): run + pass their roles.
    jobManager.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:RunTask'],
        resources: [`arn:aws:ecs:${this.region}:${this.account}:task-definition/geoproc-*`],
        conditions: { ArnEquals: { 'ecs:cluster': cluster.clusterArn } },
      }),
    );
    jobManager.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [workerTaskRole.roleArn, workerExecRole.roleArn],
      }),
    );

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
        // desiredStatus flips to STOPPED when the essential container exits; lastStatus STOPPED (billing end) follows.
        detail: { clusterArn: [cluster.clusterArn], desiredStatus: ['STOPPED'] },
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
        DATA_BUCKET: dataBucket.bucketName, // user uploads (uploads.ts)
        CLUSTER_ARN: cluster.clusterArn,
        WORKER_REPO: workerRepo.repositoryName,
        WORKER_REPO_URI: workerRepo.repositoryUri,
        EXECUTION_ROLE_ARN: workerExecRole.roleArn,
        WORKER_TASK_ROLE_ARN: workerTaskRole.roleArn,
        WORKER_LOG_GROUP: workerLogGroup.logGroupName,
      },
    });
    processesTable.grantReadWriteData(facadeFn);
    jobsTable.grantReadWriteData(facadeFn);
    echoFn.grantInvoke(facadeFn); // Phase 3 narrows this to registry-driven per-process grants

    // --- RQ2: the vessel-density jar packaged for the functions substrate (operator-registered, sync path) ---
    const vesselFaas = new lambda.DockerImageFunction(this, 'VesselDensityFaas', {
      code: lambda.DockerImageCode.fromImageAsset(path.join(REPO_ROOT, 'workers', 'vessel-density'), {
        file: 'Dockerfile.lambda',
      }),
      memorySize: 3008, // account maximum (new-account quota); Fargate task has 4096 — Eq. 3.2 uses each m
      timeout: cdk.Duration.seconds(120),
      environment: { RESULTS_BUCKET: resultsBucket.bucketName },
    });
    dataBucket.grantRead(vesselFaas);
    resultsBucket.grantPut(vesselFaas, 'jobs/*');
    vesselFaas.grantInvoke(facadeFn);

    // --- Evaluation only (examiner review, H1 second clause): the viewshed package on the functions substrate.
    // Same GDAL base and viewshed.py as the container variant; memory matches the Fargate task (2 GB).
    const viewshedFaas = new lambda.DockerImageFunction(this, 'ViewshedFaas', {
      code: lambda.DockerImageCode.fromImageAsset(path.join(REPO_ROOT, 'workers', 'viewshed'), {
        file: 'Dockerfile.lambda',
      }),
      memorySize: 2048,
      ephemeralStorageSize: cdk.Size.mebibytes(1024),
      timeout: cdk.Duration.seconds(120),
      environment: { RESULTS_BUCKET: resultsBucket.bucketName },
    });
    dataBucket.grantRead(viewshedFaas);
    resultsBucket.grantPut(viewshedFaas, 'jobs/*');

    // --- Evaluation only (examiner review, RQ2): managed batch on the same Fargate capacity.
    // The harness registers the job definition at run time with the digest-pinned vessel-density image.
    const batchJobRole = new iam.Role(this, 'BatchJobRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    dataBucket.grantRead(batchJobRole);
    resultsBucket.grantPut(batchJobRole, 'jobs/*');
    const batchCe = new batch.FargateComputeEnvironment(this, 'EvalBatchCe', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroups: [taskSg],
      maxvCpus: 8,
      spot: false,
    });
    const batchQueue = new batch.JobQueue(this, 'EvalBatchQueue', {
      computeEnvironments: [{ computeEnvironment: batchCe, order: 1 }],
    });

    // --- Async execution of FaaS-class processes (Prefer: respond-async, ADR-0005 item 12) ---
    // Event invocation; both destinations deliver the invocation record to faas-completion, which writes the
    // terminal job state. No retries: a failed user function fails its job (same as on the sync path).
    const faasCompletion = new NodejsFunction(this, 'FaasCompletion', {
      entry: path.join(REPO_ROOT, 'control', 'src', 'faas-completion.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      depsLockFilePath: path.join(REPO_ROOT, 'pnpm-lock.yaml'),
      environment: { JOBS_TABLE: jobsTable.tableName },
    });
    jobsTable.grantReadWriteData(faasCompletion);
    for (const fn of [echoFn, vesselFaas]) {
      fn.configureAsyncInvoke({
        onSuccess: new destinations.LambdaDestination(faasCompletion),
        onFailure: new destinations.LambdaDestination(faasCompletion),
        retryAttempts: 0,
      });
    }
    dispatchQueue.grantSendMessages(facadeFn);
    resultsBucket.grantRead(facadeFn); // presigned result URLs
    // User uploads (uploads.ts): presigned PUT, list and delete, confined to the uploads/ prefix.
    dataBucket.grantPut(facadeFn, 'uploads/*');
    dataBucket.grantDelete(facadeFn, 'uploads/*');
    // Preview read URLs (uploads.ts /datasets/url): own uploads + sample datasets.
    for (const p of ['uploads/*', 'dem/*', 'ais/*']) {
      facadeFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [dataBucket.arnForObjects(p)] }));
    }
    facadeFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [dataBucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': ['uploads/*'] } },
      }),
    );
    workerRepo.grant(facadeFn, 'ecr:DescribeImages', 'ecr:DescribeImageScanFindings');
    facadeFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['ecs:RegisterTaskDefinition'], resources: ['*'] }), // API supports no resource scoping
    );
    facadeFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: [workerTaskRole.roleArn, workerExecRole.roleArn] }),
    );
    facadeFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:StopTask'],
        resources: ['*'],
        conditions: { ArnEquals: { 'ecs:cluster': cluster.clusterArn } },
      }),
    );

    // --- Deployer identity: Cognito client-credentials for the DRU surface (Ch. 3.8) ---
    const userPool = new cognito.UserPool(this, 'UserPool', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new cognito.UserPoolDomain(this, 'UserPoolDomain', {
      userPool,
      cognitoDomain: { domainPrefix: `geoproc-${this.account}` },
    });
    const deployScope = new cognito.ResourceServerScope({ scopeName: 'deploy', scopeDescription: 'Deploy processes' });
    const resourceServer = userPool.addResourceServer('DruResourceServer', {
      identifier: 'geoproc',
      scopes: [deployScope],
    });
    const deployerClient = userPool.addClient('DeployerClient', {
      generateSecret: true,
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [cognito.OAuthScope.resourceServer(resourceServer, deployScope)],
      },
    });

    // --- Web UI (Ch. 4.7): static SPA on S3 behind CloudFront (OAC), PKCE public client ---
    const uiBucket = new s3.Bucket(this, 'UiBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const distribution = new cloudfront.Distribution(this, 'UiDistribution', {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(uiBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });
    const uiUrl = `https://${distribution.distributionDomainName}/`;
    // Browser uploads go straight to the data bucket with presigned PUTs from the UI origin only.
    dataBucket.addCorsRule({
      allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
      allowedOrigins: [`https://${distribution.distributionDomainName}`, 'http://localhost:5173'],
      allowedHeaders: ['content-type', 'range'],
      exposedHeaders: ['content-range', 'content-length', 'accept-ranges', 'etag'],
      maxAge: 3600,
    });
    const uiClient = userPool.addClient('UiClient', {
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: [uiUrl, 'http://localhost:5173/'],
        logoutUrls: [uiUrl, 'http://localhost:5173/'],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
    });

    const jwtAuthorizer = new HttpJwtAuthorizer('DruAuthorizer', `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`, {
      jwtAudience: [deployerClient.userPoolClientId, uiClient.userPoolClientId],
    });

    // Reads (landing, conformance, process catalog) stay public for interoperability (QA5);
    // execution and job resources require a user; deployment additionally requires the deploy scope.
    const api = new apigwv2.HttpApi(this, 'Api', {
      defaultIntegration: new HttpLambdaIntegration('FacadeIntegration', facadeFn),
      corsPreflight: {
        allowOrigins: ['*'],
        allowHeaders: ['authorization', 'content-type'],
        allowMethods: [apigwv2.CorsHttpMethod.GET, apigwv2.CorsHttpMethod.POST, apigwv2.CorsHttpMethod.PUT, apigwv2.CorsHttpMethod.DELETE],
        exposeHeaders: ['location', 'link'],
        maxAge: cdk.Duration.hours(1),
      },
    });
    const facadeIntegration = new HttpLambdaIntegration('FacadeDruIntegration', facadeFn);
    const deployScopes = ['geoproc/deploy'];
    api.addRoutes({ path: '/processes', methods: [apigwv2.HttpMethod.POST], integration: facadeIntegration, authorizer: jwtAuthorizer, authorizationScopes: deployScopes });
    api.addRoutes({ path: '/processes/{processId}', methods: [apigwv2.HttpMethod.PUT, apigwv2.HttpMethod.DELETE], integration: facadeIntegration, authorizer: jwtAuthorizer, authorizationScopes: deployScopes });
    api.addRoutes({ path: '/processes/{processId}/execution', methods: [apigwv2.HttpMethod.POST], integration: facadeIntegration, authorizer: jwtAuthorizer });
    api.addRoutes({ path: '/jobs', methods: [apigwv2.HttpMethod.GET], integration: facadeIntegration, authorizer: jwtAuthorizer });
    api.addRoutes({ path: '/jobs/{jobId}', methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.DELETE], integration: facadeIntegration, authorizer: jwtAuthorizer });
    api.addRoutes({ path: '/jobs/{jobId}/results', methods: [apigwv2.HttpMethod.GET], integration: facadeIntegration, authorizer: jwtAuthorizer });
    // User data uploads (platform extension); without these routes the public $default route would serve /uploads.
    api.addRoutes({ path: '/uploads', methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.POST, apigwv2.HttpMethod.DELETE], integration: facadeIntegration, authorizer: jwtAuthorizer });
    api.addRoutes({ path: '/datasets/url', methods: [apigwv2.HttpMethod.GET], integration: facadeIntegration, authorizer: jwtAuthorizer });

    // UI assets + runtime config (one build serves any stack). Skipped when ui/dist is absent (e.g. CI synth).
    const uiDist = path.join(REPO_ROOT, 'ui', 'dist');
    if (fs.existsSync(uiDist)) {
      new s3deploy.BucketDeployment(this, 'UiDeployment', {
        sources: [
          s3deploy.Source.asset(uiDist),
          s3deploy.Source.jsonData('config.json', {
            apiUrl: api.apiEndpoint,
            authDomain: `https://geoproc-${this.account}.auth.${this.region}.amazoncognito.com`,
            clientId: uiClient.userPoolClientId,
            redirectUri: uiUrl,
          }),
        ],
        destinationBucket: uiBucket,
        distribution,
        distributionPaths: ['/*'],
      });
    }

    new cdk.CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new cdk.CfnOutput(this, 'ProcessesTableName', { value: processesTable.tableName });
    new cdk.CfnOutput(this, 'JobsTableName', { value: jobsTable.tableName });
    new cdk.CfnOutput(this, 'EchoFunctionName', { value: echoFn.functionName });
    new cdk.CfnOutput(this, 'VesselFaasFunctionName', { value: vesselFaas.functionName });
    new cdk.CfnOutput(this, 'ViewshedFaasFunctionName', { value: viewshedFaas.functionName });
    new cdk.CfnOutput(this, 'EvalBatchQueueArn', { value: batchQueue.jobQueueArn });
    new cdk.CfnOutput(this, 'EvalBatchJobRoleArn', { value: batchJobRole.roleArn });
    new cdk.CfnOutput(this, 'WorkerExecRoleArn', { value: workerExecRole.roleArn });
    new cdk.CfnOutput(this, 'WorkerLogGroupName', { value: workerLogGroup.logGroupName });
    new cdk.CfnOutput(this, 'DataBucketName', { value: dataBucket.bucketName });
    new cdk.CfnOutput(this, 'ResultsBucketName', { value: resultsBucket.bucketName });
    new cdk.CfnOutput(this, 'WorkerRepoUri', { value: workerRepo.repositoryUri });
    new cdk.CfnOutput(this, 'DispatchQueueUrl', { value: dispatchQueue.queueUrl });
    new cdk.CfnOutput(this, 'DlqUrl', { value: dlq.queueUrl });
    new cdk.CfnOutput(this, 'TokenUrl', {
      value: `https://geoproc-${this.account}.auth.${this.region}.amazoncognito.com/oauth2/token`,
    });
    new cdk.CfnOutput(this, 'DeployerClientId', { value: deployerClient.userPoolClientId });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UiClientId', { value: uiClient.userPoolClientId });
    new cdk.CfnOutput(this, 'UiUrl', { value: uiUrl });
  }
}
