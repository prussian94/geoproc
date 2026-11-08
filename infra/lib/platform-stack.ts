import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';

// Phase 0 walking-skeleton stack: intentionally empty; Phase 1 adds registry, buckets, facade.
export class PlatformStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new cdk.CfnOutput(this, 'Phase', { value: 'phase-0-skeleton' });
  }
}
