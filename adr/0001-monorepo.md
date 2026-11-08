# ADR-0001: Monorepo inside the thesis workspace, published as its own repository

Date: 2026-11-08 — Status: accepted

## Context

The prototype is a thesis deliverable (open-source contribution) developed alongside the
thesis text. It comprises several deployable units (infra, facade, three workers, web UI)
that evolve together against one API contract.

## Decision

Single monorepo `geoproc-cloud/`, located inside the thesis workspace for day-to-day work
but initialized as an independent git repository and published separately (Apache-2.0).
Layout: `infra/` (CDK), `facade/`, `workers/{viewshed,vessel-density,ndvi-anomaly}/`,
`ui/`, `scripts/` (measurement + compliance harnesses), `adr/`.

## Consequences

- One PR can change contract + consumers atomically; CI runs the whole surface.
- Thesis text can cite stable in-repo paths.
- The thesis workspace's own git history (if any) must exclude `geoproc-cloud/`.
