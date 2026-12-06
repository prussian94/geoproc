# geoproc-cloud

Customized geospatial analysis services on public cloud: a reference implementation of
**OGC API – Processes Part 1 (Core)** and **Part 2 (Deploy, Replace, Undeploy; draft)** on AWS.
Users package their own analyses as OCI containers with a CWL descriptor, deploy them at runtime through the
API, and run them as standards-compliant services against cloud-native data (COG, GeoParquet, STAC).
A web application turns every deployed package into a map-based analysis screen, driven by UI hints that the
package declares (no per-process UI code).

M.Sc. thesis prototype — Hakan APOHAN, Istanbul Technical University, Geographical Information Technologies.
License: [Apache-2.0](LICENSE).

## What is in it

| Case study (package) | Domain | Data | Engine |
|---|---|---|---|
| `viewshed` — Terrain Visibility | defense & terrain | Copernicus DEM GLO-30 (COG) | Python + GDAL 3.9.3, Fargate |
| `vessel-density` — Maritime Traffic Density | maritime | Danish Maritime Authority AIS → GeoParquet | Java 21 + DuckDB, Fargate (and a Lambda variant for RQ2) |
| `ndvi-anomaly` — Crop Vigor Change | agriculture | Sentinel-2 L2A via public STAC (Earth Search) | Python + rasterio, Fargate |

## Architecture

```
 Browser (React + MapLibre, Cognito PKCE)      OGC clients (QGIS, scripts, the OGC ETS)
                 │  HTTPS                                   │
                 ▼                                          ▼
 CloudFront ── S3 (web UI)        API Gateway HTTP API + Cognito JWT authorizer
                                                  │
                                    Facade (Lambda, Fastify): OGC Part 1 + Part 2 (DRU)
                ┌──────────────────────┬──────────┴───────────┬──────────────────────────┐
           DynamoDB registry       SQS dispatch          Lambda (sync / async        S3 data + results
           (processes, jobs)            │                FaaS-class processes)       (presigned URLs)
                                Job manager (Lambda) ─ admission control (10 slots), job-scoped STS creds
                                        │
                                ECS Fargate: one container per job (user images from ECR, digest-pinned)
                                        │
                                EventBridge (task stopped) → completion (Lambda) → terminal job state
```

| Path | Contents |
|---|---|
| `infra/` | AWS CDK v2 app (TypeScript) — the entire platform in one stack (`GeoprocPlatform`) |
| `facade/` | OGC API – Processes facade (Node 22 + Fastify), DRU pipeline (CWL validation, digest pinning, scan gate) |
| `control/` | Job manager, completion handlers (container and FaaS), admission-control slots |
| `workers/` | Case-study packages (`viewshed/`, `vessel-density/`, `ndvi-anomaly/`) and test packages; each has a `Dockerfile` and a `package.cwl.json` |
| `ui/` | Web application (React + TypeScript, MapLibre GL); Playwright UI gate in `ui/e2e/` |
| `scripts/` | Deployment helpers, data staging, regression gates (`smoke-part1..4`), OGC ETS runner, QGIS demo |
| `eval/` | Experiment harness, validations, cost model, analysis (thesis Ch. 5); results in `eval/results/` |
| `adr/` | Architecture Decision Records (ADR-0001 … ADR-0005) |

### API

OGC API – Processes Part 1: `/`, `/conformance`, `/api`, `/processes`, `/processes/{id}`,
`/processes/{id}/execution`, `/jobs`, `/jobs/{id}` (GET, DELETE = dismiss), `/jobs/{id}/results`.
Part 2 (DRU, `geoproc/deploy` scope): `POST /processes`, `PUT /processes/{id}`, `DELETE /processes/{id}`.
Reads are public; execution and jobs need a signed-in user; jobs are visible to their owner only.

Platform extensions (outside the OGC standard): `/uploads` (presigned upload, list, delete of a user's own data
files) and `/datasets/url` (short-lived read URL for browser previews). Process descriptions carry an
`x-geoproc` block (substrate, pinned image digest, UI hints).

Execution modes: container processes run asynchronously (201 + `Location`). FaaS processes run synchronously
by default (OGC Requirement 25C) and asynchronously with `Prefer: respond-async`. Synchronous results follow
Requirements 27–32 (`response=raw` or `document`, requested outputs only).

### UI hints

A package can declare `hints["geoproc:UiHints"]` in its CWL: product name and icon, input widgets (map point,
map rectangle, slider, select, dataset with browser preview, time/date ranges), groups, result headlines,
layer legends, and download labels. The facade serves them as `x-geoproc.ui`; the web app lists only hinted
processes and renders all of them with the same code. See `workers/*/package.cwl.json` for complete examples.

## Deploy from scratch

Prerequisites: an AWS account (the reference deployment uses `eu-north-1`), AWS CLI v2 with a named profile
(`geoproc-cloud` by default), Node 22 + pnpm 9, Docker, Python 3.12 + [uv](https://docs.astral.sh/uv/).
Commands are PowerShell 7 (`scripts/*.ps1`).

```powershell
pnpm install
pnpm --filter ui run build                      # web UI bundle (deployed by the stack)
cd infra
pnpm exec cdk bootstrap --profile geoproc-cloud  # once per account/region
$env:DOCKER_CONFIG = "$env:TEMP\geoproc-docker-config"   # see "Known issues"
pnpm exec cdk deploy --profile geoproc-cloud
cd ..
.\scripts\stage-data.ps1                       # sample DEM, AIS GeoParquet and STAC catalog → data bucket
pnpm --filter facade seed:echo -- <ProcessesTableName> <EchoFunctionName>   # walking-skeleton echo processes
.\scripts\deploy-case-studies.ps1              # build, push, wait for the image scan, deploy the 3 packages (DRU)
cd eval; uv run experiments.py seed-faas; cd ..  # optional: Lambda variant of vessel-density (RQ2)
```

Stack outputs (`ApiUrl`, `UiUrl`, table names, …) are read by `scripts/_env.ps1`.
Create users in the Cognito user pool (self sign-up is disabled), e.g.
`aws cognito-idp admin-create-user --user-pool-id <UserPoolId> --username <email> --user-attributes Name=email,Value=<email> Name=email_verified,Value=true --desired-delivery-mediums EMAIL`
(the user receives a temporary password and sets their own at first sign-in).
`scripts/create-test-user.ps1` creates the automated-test user for the Playwright gate.

### Verify

```powershell
.\scripts\smoke-part1-sync.ps1     # Part 1 core, sync + async FaaS, OGC sync results
.\scripts\smoke-part2-async.ps1    # async container path, job lifecycle, dismiss
.\scripts\smoke-part3-dru.ps1      # Deploy/Replace/Undeploy, digest pinning, job-scoped credential isolation
.\scripts\smoke-part4-cases.ps1    # the three case studies end to end (+ invalid-input regression checks)
.\scripts\run-ets.ps1              # OGC ETS (TEAM Engine in Docker) against the deployed API and a local facade
cd ui; pnpm exec playwright test   # the web UI end to end (needs the test user)
```

## Evaluation (thesis Ch. 5)

`eval/` is a uv project. `experiments.py` writes raw JSONL records to `eval/results/raw/`; `analyze.py` turns
them into `eval/results/analysis.json`, `tables.md` and the figures.

| Run | Command | Purpose |
|---|---|---|
| E1 | `uv run experiments.py latency --reps 10` | latency decomposition (Eq. 3.1) |
| E2 | `uv run experiments.py concurrency --reps 10 --levels 10 50` | burst load / queueing (H3) |
| E3 | `uv run experiments.py h1 --reps 10` | Fargate vs Lambda cost crossover (H1) |
| E4 | `uv run experiments.py h2 --reps 10` | COG range reads vs full download (H2) |
| E5 | `uv run experiments.py local --reps 10` | local-execution baseline |
| — | `uv run pricing.py` / `uv run analyze.py` | price snapshot / analysis |
| — | `uv run validation/fetch_platform.py` + `validation/*_grass.py`, `*_postgis.py`, `ndvi_local.py` | correctness vs GRASS, PostGIS, rasterio |

Compliance: `scripts/run-ets.ps1` (official ETS 1.3) and the patched ETS in `eval/ets-patch/`
(two documented ETS defects; see its README). Measured code and data are tagged (see *Releases*).

## Releases

| Tag | Meaning |
|---|---|
| `measured-code` | platform code during the Phase 6 experiments |
| `measured-data` | experiment raw data and analysis outputs |
| `v1.0` | sealed implementation (web product UI, all post-evaluation fixes); the version the thesis describes |

Post-measurement changes and live image digests are listed in ADR-0005 (items 5, 10–18).

## Known issues and limits

- Lambda account concurrency in a new AWS account is 10 (shared by all functions); the job manager runs with
  `maxConcurrency: 2`, Fargate jobs are capped at 10 concurrent (admission control).
- The DRU scan gate rejects CRITICAL findings but lets a still-pending scan pass;
  `deploy-case-studies.ps1` therefore waits for the scan (ADR-0005 item 17).
- `GET /jobs` scans the jobs table (paginated); an owner-keyed index is future work.
- Docker Desktop's credential helper can break `docker login`; the scripts write registry auth into a temporary
  `DOCKER_CONFIG` instead.
- Sentinel-2 imagery is read cross-region (us-west-2) over HTTPS; result URLs are presigned for 15 minutes.
