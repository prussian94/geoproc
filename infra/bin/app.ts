#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { PlatformStack } from '../lib/platform-stack';

const app = new cdk.App();

// Region is SCP-locked to the project region (ADR-0002); account resolved from the profile.
new PlatformStack(app, 'GeoprocPlatform', {
  env: { region: 'eu-north-1' },
  description: 'geoproc-cloud: OGC API Processes Part 1+2 platform (thesis prototype)',
});
