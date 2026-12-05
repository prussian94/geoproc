# ADR-0003: Job-scoped credentials via STS session policies; permissionless task role

Date: 2026-12-05 — Status: accepted

## Context

User-supplied containers are untrusted (thesis Ch. 3.8). An ECS task role is shared by every
run of a task definition, so any data permission on it is a permission for every job, which
defeats per-job isolation (QA4).

## Decision

Registered task definitions carry a permissionless task role. For each job the job manager calls
`sts:AssumeRole` on a WorkerDataRole with an inline session policy that allows exactly:
`s3:GetObject` on the staged data bucket and `s3:PutObject` on `results/jobs/<jobId>/*`.
The temporary credentials (1 h) are injected as container environment variables, which the AWS
SDKs, the AWS CLI and GDAL `/vsis3/` all resolve before the task role.

## Consequences

- Verified by the QA4 probe: own-prefix write OK; cross-job write and read denied.
- Credentials are visible in the task's environment (ECS DescribeTasks) to platform operators —
  acceptable for this trust model; a production variant could deliver them via a sidecar.
- Jobs longer than the session lifetime need refresh (not required by the case studies).
