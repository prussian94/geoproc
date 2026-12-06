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
5. **OGC compliance: the ETS found facade defects; final result 0 failures.** The ETS
   (`ogccite/ets-ogcapi-processes10` 1.3, image `sha256:8879e2d6…11e8`, the latest published) has no
   auth parameter. Subjects (`scripts/run-ets.ps1`): **deployed**, the deployed API reached through
   `scripts/ets-auth-proxy.mjs`, which injects a deployer bearer token and rewrites the API origin in
   headers and bodies, so API Gateway, the JWT authorizer and the facade Lambda are exercised unchanged;
   **local**, the same facade code served without the authorizer. Facade defects found and fixed
   (deployed 2026-12-06, after all measurements): `/processes?limit`; OGC exception bodies for
   request-validation and body-parse 400s (Fastify's default body had no `type`); `type` on sync
   failure; a `monitor` link in `statusInfo` while a job is in progress; link origin overridable
   (`PUBLIC_BASE_URL`, local subject only); Lambda processes advertised `async-execute` but always
   ran synchronously, now async on `Prefer: respond-async` (item 12); synchronous results ignored the
   requested `outputs` and `response` and returned undeclared fields and raw `s3://` hrefs (item 13).
   Results (pass / fail / skip of 54):

   | ETS run | deployed | local |
   |---|---|---|
   | official ETS, before (commit 37158d0) | 16 / 33 / 5 (no proxy: 401s) | 36 / 13 / 5 |
   | official ETS, after all fixes | 47 / 2 / 5 | 47 / 2 / 5 |
   | patched ETS (`eval/ets-patch`, item 11) | **48 / 0 / 6** | **48 / 0 / 6** |

   The 6 skips are tests whose inputs the platform's `echo` does not have (array, bounding box,
   `pause`, an input with a declared format, mixed-type input/output); `echo` was deliberately not
   extended to the OGC reference echo (decision 2026-12-05/06). Intermediate runs on 2026-12-06 also
   used a third subject, `echo-fargate`, to cover the async path before item 12; it is no longer needed
   (two of its tests timed out: the ETS stops polling after 20 s, a Fargate job needs ≈ 27.6 s).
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
11. **ETS defects and the patched ETS (source read: `Jobs.java`, ets-ogcapi-processes10 master, commit 996dbe3,
    2024-11-22; tag 1.3 = commit 7ec421d9, unchanged since in `Jobs.java` and the bundled spec).**
    The ETS always validates against its bundled spec (`USE_LOCAL_SCHEMA` is hard-coded `true`).
    - `testJobResultsSync` matches the literal substring `rel=monitor` and takes the URL as
      `header.split(";")[0]`, keeping the `<…>` brackets. Java's `URI.create` rejects that string
      (checked with jshell: `IllegalArgumentException: Illegal character in scheme name at index
      0`), so an RFC 8288-conformant `Link: <url>; rel="monitor"` cannot pass. Resolved without a
      patch: the facade no longer creates jobs for synchronous executions (item 13; OGC Permission 7
      is optional), so Requirement 33 and this test do not apply.
    - `testJobCreationOp` and `testJobCreationRequest` validate a synchronous raw result against the
      `statusInfo` schema. They take that branch only for sync-only echo processes; resolved without a
      patch by item 12 (echo supports both modes).
    - `testJobCreationSyncRawValueOne` sends a sync request even to an async-only echo process;
      irrelevant once `echo` supports both modes.
    - `testJobCreationInputRef` and `testJobCreationInputValidation`: the ETS JSON-parses every
      synchronous 200 body, so the raw text result that Requirement 28 prescribes fails to parse
      (although the bundled spec lists "Text-based single data output"); a JSON string or object
      body instead fails the bundled schema's `oneOf` ("More than 1 schema is valid", ogcapi-processes
      issue 350). The ETS defines `checkForIssue54` for this ambiguity but never calls it. No
      conformant response passes these two tests, so they run with a patched ETS
      (`eval/ets-patch/`: official image + `Jobs.class` recompiled from the 1.3 source with a 26-line
      patch; 77 of 79 jar entries byte-identical): non-JSON sync 200 bodies are validated as strings,
      and a result is accepted when every validation item is the issue-350 ambiguity.
12. **Async execution of FaaS-class processes (2026-12-06).** `Prefer: respond-async` on a Lambda
    process: the facade writes an `accepted` job, invokes the function with `InvocationType=Event`
    and returns 201 + `Location`; Lambda's on-success and on-failure destinations deliver the
    invocation record to `control/src/faas-completion.ts`, which writes the terminal state
    (conditional on accepted/running, so dismissal wins); retries 0. No queue and no execution slot.
    Chosen over routing through the job manager, which would have needed a longer job-manager
    timeout and queue visibility (components of the H3 measurement). Without `Prefer`, execution
    stays synchronous (Requirement 25C). Gate 1 checks the path.
13. **Synchronous results per OGC Requirements 27–32 (2026-12-06).** The sync path returned the
    worker's whole output object (including undeclared fields such as echo's `jobId` and raw
    `s3://` hrefs) regardless of the request. Now: only the requested (declared) outputs, `s3://`
    hrefs presigned; `response=document` returns a results document; the default `response=raw`
    returns one output as the value itself (strings as `text/plain`, other values as JSON) and
    several as `multipart/related`. Synchronous executions create no OGC job (Permission 7 not
    taken): no `Link` header; the execution record is kept internally (`internal: true`) for audit
    and measurement and is never listed or served by `/jobs`. Clients that expect a JSON object (web
    UI, eval harness) send `response=document`.
14. **Viewshed default observer mislabelled (found 2026-12-06, by the QGIS Figure 4.2 render).** The
    observer 26.3236 E, 40.2342 N, used in E1/E2, gate 4 and the first GRASS case, was called "Chunuk
    Bair". It lies on the valley floor about 0.5 km from Kocadere village (DEM 71.2 m); the Chunuk Bair
    coordinate of the en.wikipedia "Battle of Chunuk Bair" article (26.3085 E, 40.2520 N; DEM 265.9 m)
    is about 2.4 km to the north-west. All measurements stay valid (only the name was wrong); the point is
    now called "Kocadere valley". Chunuk Bair was added as a fourth GRASS observer: 98.09 % agreement,
    κ 0.866, 21.99 vs 26.54 km²; the rerun reproduced the three earlier cases exactly.
15. **Viewshed accepted an observer outside its DEM (found 2026-12-06 by the user in the web UI).** With an
    uploaded DEM and the default observer elsewhere, `gdal.Warp` filled the missing window with 0 and the
    job reported "successful" (94 km² "visible" over a flat plane). The worker (v1.0.2+) now rejects an
    observer outside the DEM, a radius window leaving it, or a no-data observer cell (exit 2). Failure
    reasons reach the user: a worker may write `error.json` to its output prefix, the completion handler
    stores it as `failureMessage`, the facade serves it as OGC `statusInfo.message` (FaaS jobs: the
    Lambda error message). Valid inputs are unaffected: the new image reproduces the validated
    viewshed pixel for pixel. Gate 4 has a regression check.
16. **Product web UI driven by package UI hints (2026-12-06).** Packages may declare
    `hints["geoproc:UiHints"]` (product name/category/icon, widgets such as map point, map rectangle,
    slider, select, dataset with browser preview, time/date ranges, result headlines, layer legends, a
    STAC scene-availability check). The facade serves them as `x-geoproc.ui` in the process
    description; the UI renders any hinted process with the same generic code and lists only hinted
    processes (the test processes declare none). Extensions outside OGC API – Processes:
    `/uploads` (presigned PUT/list/delete under `uploads/<user>/`) and `/datasets/url` (short-lived
    read URL + size for previews of own uploads and the sample datasets). ETS stays 48/0/6 (patched).
17. **Scan gate passed images whose scan was still pending (found 2026-12-06).** The DRU scan gate
    rejects CRITICAL findings but, by prototype policy, lets a pending scan through. viewshed v1.0.2
    (`sha256:772dd271…`) was deployed that way although its completed scan showed 85 CRITICAL and
    484 HIGH findings, all in Ubuntu packages of the 2024 base image (curl, OpenSSL, Pillow, Python,
    glibc, …). The next replace was rejected by the gate. Fix: `apt-get upgrade` on the same pinned
    GDAL 3.9.3 base; v1.0.3 (`sha256:7f855a70…`) scans with zero findings and reproduces the validated
    output pixel for pixel. Operational rule: push, wait for the scan, then deploy. Thesis Ch. 4.4 should
    state the pending-scan policy and this observation.
18. **Image digests after the post-measurement redeploys.** Measured (E1–E5, validations): viewshed
    `d4588750…` (v1.0.1), vessel-density `b36dc7f0…` (v1.0.1), ndvi-anomaly `1233d834…` (v1.0.3).
    Sealed (`v1.0`, 2026-12-06): viewshed `7f855a70…` (v1.0.4), vessel-density `1b7c32a4…` (v1.0.3; same
    source, the Java build is not byte-reproducible; 42 HIGH / 0 CRITICAL), ndvi-anomaly unchanged
    `1233d834…` (v1.0.5). The last redeploys changed descriptors only (UI hints, download labels); every image
    scan was COMPLETE with 0 CRITICAL before deployment.
