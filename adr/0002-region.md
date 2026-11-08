# ADR-0002: Deployment region eu-north-1 (SCP-forced); Sentinel-2 read cross-region

Date: 2026-11-08 — Status: accepted (supersedes the us-west-2 plan decision of 2026-11-08)

## Context

The AWS account is a "new AWS experience" project: service control policies restrict all
regional resource creation to the project region, eu-north-1. The original plan chose
us-west-2 to colocate with the public Sentinel-2 L2A COG archive.

## Decision

Deploy everything to eu-north-1. The ndvi-anomaly process reads Sentinel-2 COGs
cross-region over public HTTPS at run time.

## Consequences

- T_data for the ndvi workload includes trans-region latency — representative of the
  common real-world posture (most deployments are not colocated with EO archives), and
  measured explicitly in the H2 experiment (thesis Section 5.6.3).
- Staged data (DEM, AIS GeoParquet) lives in eu-north-1 S3 — same-region range reads.
- eu-north-1 service gaps (Rekognition, Textract, Personalize, App Runner) are irrelevant
  to the platform's capability set.
- No cross-region AWS actions anywhere (SCP would deny them): single-region CDK app.
