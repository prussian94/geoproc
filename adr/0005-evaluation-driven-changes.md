# ADR-0005: Evaluation-driven changes and findings (Phase 6)

Date: 2026-12-05 — Status: accepted

Each item below was found by a Phase 6 measurement or validation step, not by design review.

## Platform changes

1. **Atomic admission control.** The concurrency cap was a table scan followed by `throw` (SQS
   redelivery after the 120 s visibility timeout, dead-letter after 3 receives). A 50-job burst
   would have dead-lettered most of the queue, and scan-then-launch races could exceed the cap.
   Now: a conditional `ADD` on a slot counter item (`#slots`) in the jobs table; over-cap
   messages get `ChangeMessageVisibility(10 s)` and are reported as batch-item failures;
   `maxReceiveCount` 100; SQS event source `maxConcurrency` 2, because the new account's Lambda
   concurrency limit is 10, shared by every function.
2. **Completion on container exit.** The completion Lambda reacted only to `lastStatus=STOPPED`,
   which arrives about 25 s after the container exits (ENI teardown). The rule now matches
   `desiredStatus=STOPPED`: the job turns terminal on container exit (T_persist 26 s to 10 s;
   viewshed end-to-end 45.6 s to 29.454 s, the E1 median T_job for viewshed-10km, n = 10,
   `eval/results/tables.md`). The final `STOPPED` event records the billing timestamps
   (`pullStartedAt`, `stoppedAt`, task cpu/memory) and releases the slot exactly once. Slots stay
   held until `STOPPED` because Fargate quota and billing run until then.
3. **FaaS variant of vessel-density (RQ2).** Same jar, `public.ecr.aws/lambda/java:21`, POJO
   handler. Memory is 3008 MB, the account maximum (the Fargate task has 4096 MB); Eq. 3.2 uses each
   substrate's own memory size. It is registered by the operator, not through DRU: user-deployable
   packages remain container-only, because the job-scoped STS session-policy isolation (ADR-0003)
   has no equivalent for a shared function role.

## Findings that changed code or claims

4. **NDVI offset double-applied (correctness bug, found by validation).** Earth Search items flagged
   `earthsearch:boa_offset_applied: true` still advertise `raster:bands.offset = -0.1`. Applying it
   again produced NDVI > 1 (baseline median 1.12) and the implausible mean of 0.89. The worker now
   skips the offset for flagged items; the corrected mean is 0.58 (median 0.73, 30 % below 0.3).
   The Çumra AOI is plausible and is kept. An independent local implementation with the same
   mistake agreed to 2.4e-4, so agreement alone could not catch the bug; the physical-range check did.
5. **OGC ETS cannot authenticate; facade defects it found.** `ogccite/ets-ogcapi-processes10`
   (image `sha256:8879e2d6…11e8`, built 2025-01-07) has no auth parameter, so against the deployed
   API almost all job tests fail with authorizer 401s (API Gateway's 401 body also lacks an OGC
   `type`). The suite therefore also runs against the same facade code served locally without the
   authorizer, twice: with `echoprocessid=echo` (Lambda, sync) and with `echo-fargate` (container,
   async). The ETS decides async support from the echo process alone, so only the second subject
   exercises the async path (`scripts/run-ets.ps1`). Facade fixes, deployed 2026-12-06 after all
   measurements: `/processes?limit`; absolute `rel=monitor` Link on sync execution; exception
   `type` on sync failure; OGC exception bodies for request-validation and body-parse 400s
   (previously Fastify's default body); a `monitor` link in `statusInfo` while a job is in
   progress; Lambda processes advertise only `sync-execute` (they had advertised `async-execute`
   but always ran synchronously); `PUBLIC_BASE_URL` so the local subject's links are reachable
   (they pointed at `https://host.docker.internal/…`, port 443).
   Results (pass / fail / skip of 54), before (commit 37158d0) and after:
   deployed 16/33/5 → 17/24/13; local `echo` 36/13/5 → 36/5/13; local `echo-fargate` – → 46/3/5.
   Remaining failures: deployed, 401s from the authorizer; local, the ETS defects of item 11; the
   two async failures say "Server did not return result in 20 seconds": the ETS stops polling after
   20 s, while provisioning plus persistence alone take ≈ 27.6 s in E1 (viewshed-10km medians:
   T_prov 17.329 s + T_persist 10.313 s), before any queueing behind the cap of 10.
6. **H3 model amendment.** Erlang-C requires utilisation ρ < 1. A 50-job burst in 60 s with about
   40 s of slot occupancy gives ρ ≈ 3, so the burst is a transient, not a steady state. H3 is
   evaluated against a transient queue simulation (actual arrival times, c = 10, measured
   occupancy). It runs in two variants: FIFO, and the implemented 10 s re-poll admission. The
   a-priori Erlang-C formulation in Ch. 3.11 stays unchanged; the amendment and its result are
   reported in Ch. 5 (decision 2026-12-06).
7. **No stock QGIS client.** Neither QGIS 3.44 core nor the official plugin repository provides an
   OGC API – Processes client. Figure 4.2 uses an unmodified QGIS with a short PyQGIS script
   (`eval/qgis_client_demo.py`) that does the protocol steps through QGIS's network stack and
   loads the results as native layers. The Ch. 4.7 wording must change.
8. **Measurement-host hygiene.** A PostgreSQL installer left `CURL_CA_BUNDLE`, `PROJ_LIB` and
   `GDAL_DATA` pointing at its own (partly missing) files. The harness sanitizes them for its own
   process only.
9. **`GET /jobs` truncated by an unpaginated scan (found 2026-12-05, during E2).** `listJobs()` and
   `listProcesses()` issued a single DynamoDB Scan, which returns at most 1 MB. Once the jobs table
   outgrew one page, `/jobs` silently omitted jobs (live table: one page = 783 of 800 items). The
   harness polls `/jobs`, so the last E2 burst was only collected after its timeout fallback to
   per-job `GET /jobs/{id}`; the measurements are unaffected because they come from server-side
   job timestamps. Fix (commit ccc728b): scans follow `LastEvaluatedKey`, `/jobs` filters by owner
   server-side and honours the OGC `limit` parameter. Deployed 2026-12-06 with the facade fixes of
   item 5. A Scan still reads the whole table per request; an owner-keyed index with paging links
   is recorded as future work.
10. **FaaS image digest not recorded by the harness.** The H1 environment records list
    `imageDigest: null` for `vessel-density-faas`. The digest was recovered from Lambda before the
    2026-12-06 deploy replaced the image (comment-only source change plus floating base images):
    `sha256:fcbdc708…bc36`, created 2026-12-05T15:25:38Z. CloudTrail shows only configuration
    updates afterwards (the harness's `COLD_TAG` cold-start forcing), so this image served every H1
    invocation. Record: `eval/results/faas-image-measured.json`. A `.dockerignore` now keeps local
    `target/` builds out of the asset hash.
11. **ETS defects (source read: `Jobs.java`, ets-ogcapi-processes10 master, commit 996dbe3,
    2024-11-22).** Local failures not caused by the facade:
    - `testJobResultsSync` matches the literal substring `rel=monitor` and takes the URL as
      `header.split(";")[0]`, keeping the `<…>` brackets. Java's `URI.create` rejects that string
      (checked with jshell: `IllegalArgumentException: Illegal character in scheme name at index
      0`), so an RFC 8288-conformant `Link: <url>; rel="monitor"` cannot pass. The facade keeps the
      RFC form (decision 2026-12-06).
    - `testJobCreationOp` and `testJobCreationRequest` validate a synchronous 200 raw result against
      the `getStatus` (statusInfo) schema, so any raw sync result fails (`jobID`/`status`/`type`
      required).
    - `testJobCreationInputRef` and `testJobCreationInputValidation`: openapi4j reports "More than 1
      schema is valid" (`oneOf`). The ETS defines `checkForIssue54` to tolerate this known schema
      ambiguity (ogcapi-processes issue 350) but never calls it.
    - `testJobCreationSyncRawValueOne` sends a sync `response=raw` request even when the echo
      process is async-only and expects `teststring` in the 201 body.
