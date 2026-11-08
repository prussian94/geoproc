# geoproc-cloud

Customized geospatial analysis services on public cloud — a reference implementation of
OGC API – Processes Part 1 (Core) and Part 2 (Deploy, Replace, Undeploy, draft) on AWS.
Users package their own raster/vector analyses as OCI containers with CWL descriptors,
deploy them at runtime, and consume them as standards-compliant web services executing
against cloud-native data (COG, GeoParquet, STAC).

M.Sc. thesis prototype — Hakan APOHAN, Istanbul Technical University, Geographical
Information Technologies. License: Apache-2.0.

## Layout

| Path | Contents |
|---|---|
| `infra/` | AWS CDK app (TypeScript) — the entire platform, one `cdk deploy` |
| `facade/` | OGC API – Processes facade (Node 22 + Fastify) |
| `workers/viewshed/` | GDAL CLI process package (military case) |
| `workers/vessel-density/` | Java 21 + Arrow/JTS process package (marine case; dual Fargate/Lambda) |
| `workers/ndvi-anomaly/` | Python + rasterio/pystac-client package (agriculture case) |
| `ui/` | Web client (React + TS, MapLibre GL) |
| `scripts/` | Measurement + compliance harnesses (thesis Ch. 5 evidence) |
| `adr/` | Architecture Decision Records |

## Status

Phase 0 — walking skeleton. See the thesis workspace `implementation-plan.md` for the
phase gates.
