# ADR-0004: Case-study implementation choices (Phase 4/5)

Date: 2026-12-05 — Status: accepted

## Decisions

1. **vessel-density uses DuckDB (JDBC) instead of Arrow/Parquet + JTS** (deviation from thesis
   Ch. 4.6 draft). DuckDB reads GeoParquet and performs the grid aggregation in SQL in one
   dependency; the JVM runtime is preserved, so the three-runtime claim (P1) still holds.
   The grid is anchored at (0,0) so any client can reproduce cell ids — enables an exact local
   baseline (verified: identical positions and cell counts).
2. **Lambda packaging of vessel-density is deferred to Phase 6** (the RQ2 experiment), where the
   FaaS variant and its I/O path are built together with the measurement harness.
3. **Execution and job resources now require authentication** (Cognito JWT); reads stay public
   for interoperability. Job metadata is scoped to the caller (FR8). Deployment requires the
   `geoproc/deploy` scope, which end-user UI tokens do not carry.
4. **Result-rendering convention for generic clients:** outputs carry media types; GeoJSON
   outputs are drawn as layers (choropleth on a `value` property, quantile stops); a `preview`
   PNG plus `summary.previewBounds` (EPSG:3857-aligned corners) is drawn as an image overlay.
   This keeps the web UI free of per-process code (P2).
5. **CORS preflight is answered by the facade**: the public `$default` route also catches
   `OPTIONS`, so API Gateway's built-in preflight never runs.
