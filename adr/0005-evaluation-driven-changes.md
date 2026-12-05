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
   viewshed end-to-end 45.6 s to 32.4 s). The final `STOPPED` event records the billing timestamps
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
5. **OGC ETS cannot authenticate.** Against the deployed API, 32 of 33 failures are
   authorizer 401s, or 401 bodies without an OGC `type`. The suite is therefore also run against
   the same facade code served locally without the authorizer (`scripts/run-ets.ps1`). Fixed
   defects: `/processes?limit`, the absolute `rel=monitor` Link on sync execution, and an exception
   `type` on sync failure. Remaining deviation: the platform's `echo` is a minimal sync-only FaaS
   process, not the OGC reference echo (async, typed inputs) that the ETS jobs tests assume.
6. **H3 model amendment.** Erlang-C requires utilisation ρ < 1. A 50-job burst in 60 s with about
   40 s of slot occupancy gives ρ ≈ 3, so the burst is a transient, not a steady state. H3 is
   evaluated against a transient queue simulation (actual arrival times, c = 10, measured
   occupancy). It runs in two variants: FIFO, and the implemented 10 s re-poll admission. The
   Erlang-C formulation in Ch. 3.11 is to be corrected accordingly.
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
   server-side and honours the OGC `limit` parameter. Not yet deployed (2026-12-05); it ships with
   the facade fixes of item 5. A Scan still reads the whole table per request; an owner-keyed index with paging links is
   recorded as future work.
