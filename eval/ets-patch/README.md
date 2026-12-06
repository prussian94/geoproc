# Patched OGC ETS for OGC API – Processes Part 1 (thesis 5.5)

`geoproc/ets-ogcapi-processes10:1.3-geoproc-patch` = the official image
`ogccite/ets-ogcapi-processes10@sha256:8879e2d6…11e8` (ETS 1.3, the latest published image, built 2025-01-07)
with one file changed: `org/opengis/cite/ogcapiprocesses10/jobs/Jobs.class` (and its enum
`Jobs$SupportedExecutionModes.class`, recompiled alongside), built from the 1.3 tag source
(commit `7ec421d9`) plus [`Jobs-1.3-geoproc.patch`](Jobs-1.3-geoproc.patch). Verified: 77 of 79 jar entries are
byte-identical (CRC) to the official jar. `Jobs.java` and the bundled OpenAPI are unchanged on the ETS master
branch since 1.3 (checked 2026-12-06), so no newer upstream version contains a fix.

Upstream status (checked 2026-12-07): both defects are reported in
[ets-ogcapi-processes10#106](https://github.com/opengeospatial/ets-ogcapi-processes10/issues/106) (2025-10-22), and the open
pull request [#107](https://github.com/opengeospatial/ets-ogcapi-processes10/pull/107) (2026-12-02, not merged) makes the
same two changes. #107 skips schema validation for non-JSON `execute` 200 responses instead of validating them as
strings, and re-applies the `checkForIssue54` tolerance; this patch was written independently and gives the same result.

Build: `./build.ps1` (Docker + git). Run: `scripts/run-ets.ps1 -EtsImage geoproc/ets-ogcapi-processes10:1.3-geoproc-patch`
(writes `eval/results/compliance-ets*-patched-testng.xml`; the official-ETS result files are kept).

## The two changes (both in `Jobs.validateResponse`)

1. **Raw text results of synchronous execution are validated as strings.** OGC 18-062r2 Requirement 28 makes the
   response to a synchronous, `response=raw`, single-output execution the output value itself in the output's media
   type, here `text/plain`. The ETS always JSON-parses the body, so `teststring` failed with
   `Unrecognized token 'teststring'` before any validation, although the ETS's own bundled spec lists
   "Text-based single data output" as a valid 200 response. Patched: if, and only if, the operation is `execute`
   with status 200 and the body is not JSON, it is validated as a string value.
2. **The known `oneOf` ambiguity of the OGC schemas is tolerated.** A string value matches several `oneOf`
   branches (`type: string`, `format: binary`, `format: byte`), so validators report
   "More than 1 schema is valid" (ogcapi-processes issue 350). The ETS already contains `checkForIssue54` for this
   purpose but never calls it. Patched: a result is accepted only if **every** validation item is that message
   (stricter than `checkForIssue54`, which inspects only the first item).

Effect (2026-12-06, both subjects identical): official ETS 47 pass / 2 fail / 5 skip → patched 48 / 0 / 6.
`testJobCreationInputRef` passes; `testJobCreationInputValidation` gets past the parse and skips its second half
("No input with specified format found") because `echo` has no input with a declared format.

## Other ETS defects (no patch needed; the facade passes these tests without one)

- `testJobResultsSync` matches the literal substring `rel=monitor` and takes the URL as `header.split(";")[0]`,
  which keeps the `<…>` brackets of an RFC 8288 Link header (`URI.create` rejects it; checked with jshell). The facade
  creates no job for synchronous executions (Permission 7 not taken), so the test does not apply.
- `testJobCreationOp`/`testJobCreationRequest` validate a synchronous raw result against the `statusInfo` schema;
  they take that branch only for sync-only echo processes. `echo` supports both modes, so they take the async branch.
