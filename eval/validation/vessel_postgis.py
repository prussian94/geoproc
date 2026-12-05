"""Vessel-density validation: platform grid vs an independent PostGIS aggregation (thesis 5.3).

Positions are loaded into PostGIS from the GeoParquet WKB geometry column (not the lon/lat columns the
worker uses), the grid is re-derived in SQL, and every cell is compared (positions and distinct vessels).
"""
from __future__ import annotations

import io
import json
import secrets
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import RAW_DIR, utcnow  # noqa: E402

import duckdb  # noqa: E402
import psycopg  # noqa: E402

WORK = Path(__file__).resolve().parent / "work"
PARQUET = Path(__file__).resolve().parents[2] / ".cache" / "ais" / "aisdk-2026-11-13.parquet"
IMAGE = "postgis/postgis:16-3.4"
NAME, PORT = "geoproc-validation-postgis", 55432


def main() -> None:
    pw = secrets.token_urlsafe(16)  # throwaway local container, never persisted
    subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
    subprocess.run(["docker", "run", "-d", "--name", NAME, "-e", f"POSTGRES_PASSWORD={pw}",
                    "-p", f"127.0.0.1:{PORT}:5432", IMAGE], check=True, capture_output=True)
    try:
        dsn = f"host=127.0.0.1 port={PORT} user=postgres password={pw} dbname=postgres"
        for _ in range(60):
            try:
                conn = psycopg.connect(dsn, autocommit=True)
                conn.execute("SELECT postgis_full_version()")
                break
            except psycopg.OperationalError:
                time.sleep(2)
        else:
            raise RuntimeError("PostGIS did not start")

        schema = duckdb.sql(f"DESCRIBE SELECT * FROM read_parquet('{PARQUET.as_posix()}')").fetchall()
        print("parquet schema:", [(c[0], c[1]) for c in schema])
        conn.execute("CREATE TABLE ais (mmsi bigint, ts timestamp, ship_type text, wkb bytea)")
        t0 = time.time()
        duckdb.sql("SET enable_geoparquet_conversion = false")  # pass the raw WKB bytes through untouched
        buf = duckdb.sql(
            f"SELECT mmsi, strftime(ts, '%Y-%m-%d %H:%M:%S.%f'), coalesce(ship_type, ''), '\\x' || hex(geometry) "
            f"FROM read_parquet('{PARQUET.as_posix()}')").fetchall()
        with conn.cursor() as cur, cur.copy("COPY ais (mmsi, ts, ship_type, wkb) FROM STDIN") as cp:
            for row in buf:
                cp.write_row(row)
        conn.execute("ALTER TABLE ais ADD COLUMN geom geometry(Point, 4326)")
        conn.execute("UPDATE ais SET geom = ST_GeomFromWKB(wkb, 4326)")
        print(f"loaded {len(buf)} rows into PostGIS in {time.time() - t0:.0f}s")

        summary = json.loads((WORK / "vessel-default" / "summary.json").read_text())
        start, end, cell = summary["start"], summary["end"], summary["cellSizeM"]
        mid = conn.execute("SELECT (min(ST_Y(geom)) + max(ST_Y(geom))) / 2 FROM ais WHERE ts >= %s AND ts < %s",
                           (start, end)).fetchone()[0]
        dlat = cell / 111_320.0
        dlon = cell / (111_320.0 * __import__("math").cos(__import__("math").radians(mid)))
        rows = conn.execute(
            "SELECT floor(ST_X(geom) / %s)::bigint, floor(ST_Y(geom) / %s)::bigint, count(*), count(DISTINCT mmsi) "
            "FROM ais WHERE ts >= %s AND ts < %s GROUP BY 1, 2", (dlon, dlat, start, end)).fetchall()
        ref = {(r[0], r[1]): (r[2], r[3]) for r in rows}

        fc = json.loads((WORK / "vessel-default" / "density.geojson").read_text())
        plat = {(f["properties"]["ix"], f["properties"]["iy"]): (f["properties"]["value"], f["properties"]["vessels"])
                for f in fc["features"]}
        common_cells = plat.keys() & ref.keys()
        result = {
            "at": utcnow(), "reference": f"PostGIS ({IMAGE}), geometry from WKB", "jobId":
                json.loads((WORK / "cases.json").read_text())["vessel-default"]["jobId"],
            "window": [start, end], "cellSizeM": cell,
            "midLatPlatform": summary["midLat"], "midLatPostgis": mid,
            "cellsPlatform": len(plat), "cellsPostgis": len(ref), "cellsBoth": len(common_cells),
            "cellsOnlyPlatform": len(plat.keys() - ref.keys()), "cellsOnlyPostgis": len(ref.keys() - plat.keys()),
            "positionsPlatform": sum(v[0] for v in plat.values()), "positionsPostgis": sum(v[0] for v in ref.values()),
            "cellsCountEqual": sum(plat[k][0] == ref[k][0] for k in common_cells),
            "cellsVesselsEqual": sum(plat[k][1] == ref[k][1] for k in common_cells),
            "maxAbsCountDiff": max((abs(plat[k][0] - ref[k][0]) for k in common_cells), default=0),
        }
        print(json.dumps(result, indent=2))
        (RAW_DIR.parent / "validation-vessel.json").write_text(json.dumps(result, indent=2))
    finally:
        subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)


if __name__ == "__main__":
    main()
