# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb>=1.1", "pyarrow>=17", "numpy>=1.26"]
# ///
"""Stage case-study data locally (thesis 5.1): DEM COG, AIS day -> GeoParquet, static STAC catalog.

Usage: uv run scripts/stage_data.py <data-bucket-name>
Uploads are done by stage-data.ps1 with the AWS CLI (credential handling stays in one place).
"""
import json
import sys
import urllib.request
import zipfile
from pathlib import Path

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache"

DEM_TILE = "Copernicus_DSM_COG_10_N40_00_E026_00_DEM"
DEM_URL = f"https://copernicus-dem-30m.s3.amazonaws.com/{DEM_TILE}/{DEM_TILE}.tif"
AIS_DAY = "2026-11-13"
AIS_URL = f"http://aisdata.ais.dk/aisdk-{AIS_DAY}.zip"
AIS_BBOX = (10.0, 54.5, 13.0, 56.5)  # Danish straits: Great Belt, Øresund, Fehmarn Belt


def download(url: str, dest: Path) -> Path:
    if dest.exists() and dest.stat().st_size > 0:
        print(f"cached: {dest.name}")
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    print(f"downloading {url}")
    tmp = dest.with_suffix(dest.suffix + ".part")
    with urllib.request.urlopen(url) as r, open(tmp, "wb") as f:
        total = int(r.headers.get("Content-Length", 0))
        done = 0
        while chunk := r.read(8 * 1024 * 1024):
            f.write(chunk)
            done += len(chunk)
            if total:
                print(f"  {done / total:6.1%}", end="\r")
    tmp.rename(dest)
    print(f"\n  -> {dest} ({dest.stat().st_size / 1e6:.1f} MB)")
    return dest


def wkb_points(lon: np.ndarray, lat: np.ndarray) -> pa.Array:
    rec = np.empty(len(lon), dtype=np.dtype([("bo", "u1"), ("t", "<u4"), ("x", "<f8"), ("y", "<f8")], align=False))
    rec["bo"], rec["t"], rec["x"], rec["y"] = 1, 1, lon, lat
    raw = rec.tobytes()
    return pa.array([raw[i * 21:(i + 1) * 21] for i in range(len(lon))], type=pa.binary())


def stage_ais() -> Path:
    out = CACHE / "ais" / f"aisdk-{AIS_DAY}.parquet"
    if out.exists():
        print(f"cached: {out.name}")
        return out
    zpath = download(AIS_URL, CACHE / "ais" / f"aisdk-{AIS_DAY}.zip")
    csv_path = CACHE / "ais" / f"aisdk-{AIS_DAY}.csv"
    if not csv_path.exists():
        with zipfile.ZipFile(zpath) as z:
            name = next(n for n in z.namelist() if n.endswith(".csv"))
            with z.open(name) as src, open(csv_path, "wb") as dst:
                while chunk := src.read(16 * 1024 * 1024):
                    dst.write(chunk)
    minx, miny, maxx, maxy = AIS_BBOX
    con = duckdb.connect()
    cur = con.execute(
        f"""
        SELECT strptime("# Timestamp", '%d/%m/%Y %H:%M:%S') AS ts,
               CAST(MMSI AS BIGINT) AS mmsi,
               CAST(Longitude AS DOUBLE) AS lon,
               CAST(Latitude AS DOUBLE) AS lat,
               COALESCE(NULLIF("Ship type", ''), 'Undefined') AS ship_type,
               TRY_CAST(SOG AS DOUBLE) AS sog
        FROM read_csv('{csv_path.as_posix()}', header=true, all_varchar=true)
        WHERE "Type of mobile" IN ('Class A', 'Class B')
          AND TRY_CAST(Longitude AS DOUBLE) BETWEEN {minx} AND {maxx}
          AND TRY_CAST(Latitude AS DOUBLE) BETWEEN {miny} AND {maxy}
        ORDER BY ts
        """
    )
    # DuckDB renamed fetch_arrow_table -> to_arrow_table across releases.
    tbl = cur.to_arrow_table() if hasattr(cur, "to_arrow_table") else cur.fetch_arrow_table()
    lon = tbl["lon"].to_numpy()
    lat = tbl["lat"].to_numpy()
    tbl = tbl.append_column("geometry", wkb_points(lon, lat))
    geo = {
        "version": "1.0.0",
        "primary_column": "geometry",
        "columns": {
            "geometry": {
                "encoding": "WKB",
                "geometry_types": ["Point"],
                "crs": None,  # null CRS = OGC:CRS84 per GeoParquet 1.0
                "bbox": [float(lon.min()), float(lat.min()), float(lon.max()), float(lat.max())],
            }
        },
    }
    tbl = tbl.replace_schema_metadata({b"geo": json.dumps(geo).encode()})
    pq.write_table(tbl, out, compression="zstd", row_group_size=256_000)
    print(f"AIS GeoParquet: {tbl.num_rows:,} positions -> {out} ({out.stat().st_size / 1e6:.1f} MB)")
    csv_path.unlink()
    return out


def stac_catalog(bucket: str, ais_rows_bbox: list[float]) -> Path:
    base = CACHE / "stac"
    base.mkdir(parents=True, exist_ok=True)
    root = f"s3://{bucket}/stac"

    def link(rel, href, typ="application/json"):
        return {"rel": rel, "href": href, "type": typ}

    catalog = {
        "type": "Catalog", "stac_version": "1.0.0", "id": "geoproc-staged",
        "description": "Platform-staged inputs for the geoproc-cloud case studies",
        "links": [link("root", "./catalog.json"), link("child", "./dem/collection.json"), link("child", "./ais/collection.json")],
    }
    collections = {
        "dem": {
            "title": "Copernicus DEM GLO-30 (Çanakkale tile)", "license": "proprietary",
            "bbox": [26.0, 40.0, 27.0, 41.0], "interval": ["2011-01-01T00:00:00Z", "2015-01-01T00:00:00Z"],
            "item": {
                "id": DEM_TILE, "bbox": [26.0, 40.0, 27.0, 41.0], "datetime": None,
                "start": "2011-01-01T00:00:00Z", "end": "2015-01-01T00:00:00Z",
                "asset": ("elevation", f"s3://{bucket}/dem/copernicus-glo30/{DEM_TILE}.tif",
                          "image/tiff; application=geotiff; profile=cloud-optimized"),
            },
        },
        "ais": {
            "title": f"DMA AIS positions, Danish straits, {AIS_DAY}", "license": "other",
            "bbox": ais_rows_bbox, "interval": [f"{AIS_DAY}T00:00:00Z", f"{AIS_DAY}T23:59:59Z"],
            "item": {
                "id": f"aisdk-{AIS_DAY}", "bbox": ais_rows_bbox, "datetime": None,
                "start": f"{AIS_DAY}T00:00:00Z", "end": f"{AIS_DAY}T23:59:59Z",
                "asset": ("positions", f"s3://{bucket}/ais/dma/aisdk-{AIS_DAY}.parquet", "application/vnd.apache.parquet"),
            },
        },
    }
    for cid, c in collections.items():
        (base / cid).mkdir(exist_ok=True)
        it = c["item"]
        w, s, e, n = it["bbox"]
        item = {
            "type": "Feature", "stac_version": "1.0.0", "id": it["id"], "collection": cid,
            "bbox": it["bbox"],
            "geometry": {"type": "Polygon", "coordinates": [[[w, s], [e, s], [e, n], [w, n], [w, s]]]},
            "properties": {"datetime": it["datetime"], "start_datetime": it["start"], "end_datetime": it["end"]},
            "assets": {it["asset"][0]: {"href": it["asset"][1], "type": it["asset"][2], "roles": ["data"]}},
            "links": [link("root", "../catalog.json"), link("parent", "./collection.json"), link("collection", "./collection.json")],
        }
        coll = {
            "type": "Collection", "stac_version": "1.0.0", "id": cid, "title": c["title"],
            "description": c["title"], "license": c["license"],
            "extent": {"spatial": {"bbox": [c["bbox"]]}, "temporal": {"interval": [c["interval"]]}},
            "links": [link("root", "../catalog.json"), link("parent", "../catalog.json"), link("item", f"./{it['id']}.json", "application/geo+json")],
        }
        (base / cid / "collection.json").write_text(json.dumps(coll, indent=2))
        (base / cid / f"{it['id']}.json").write_text(json.dumps(item, indent=2))
    (base / "catalog.json").write_text(json.dumps(catalog, indent=2))
    print(f"STAC catalog -> {base} (root {root}/catalog.json)")
    return base


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: stage_data.py <data-bucket-name>")
    download(DEM_URL, CACHE / "dem" / f"{DEM_TILE}.tif")
    ais = stage_ais()
    bbox = json.loads(pq.read_schema(ais).metadata[b"geo"])["columns"]["geometry"]["bbox"]
    stac_catalog(sys.argv[1], bbox)
