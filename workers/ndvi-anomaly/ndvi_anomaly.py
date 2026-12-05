"""NDVI anomaly / crop-vigor monitoring process package (agriculture case, thesis 5.4).

Contract (Ch. 3.4): INPUT_JSON, OUTPUT_PREFIX, job-scoped AWS env credentials (results write only).
Scenes are discovered at run time from a public STAC API; only the AOI windows of the red/nir/scl
COGs are read over HTTPS (compute-to-data, RQ3/H2). Byte counts are reported for the H2 experiment.
"""
import io
import json
import math
import os
import time

import boto3
import numpy as np
import rasterio
from pystac_client import Client
from rasterio.enums import Resampling
from rasterio.features import geometry_mask, shapes, sieve
from rasterio.transform import from_origin
from rasterio.vrt import WarpedVRT
from rasterio.warp import reproject, transform_bounds, transform_geom

VALID_SCL = [4, 5, 6, 7]  # vegetation, bare soil, water, unclassified — clouds/shadows excluded


def s3_split(uri: str) -> tuple[str, str]:
    bucket, _, key = uri.removeprefix("s3://").partition("/")
    return bucket, key


def read_aligned(href: str, crs, transform, w: int, h: int, resampling) -> np.ndarray:
    with rasterio.open(href) as src, WarpedVRT(src, crs=crs, transform=transform, width=w, height=h,
                                               resampling=resampling, src_nodata=0, nodata=0) as vrt:
        return vrt.read(1)


def composite(items, crs, transform, w, h) -> tuple[np.ndarray, list[str]]:
    stack, used = [], []
    for it in items:
        red_a, nir_a = it.assets["red"], it.assets["nir"]
        rb = (red_a.extra_fields.get("raster:bands") or [{}])[0]
        nb = (nir_a.extra_fields.get("raster:bands") or [{}])[0]
        red_dn = read_aligned(red_a.href, crs, transform, w, h, Resampling.bilinear).astype("float32")
        nir_dn = read_aligned(nir_a.href, crs, transform, w, h, Resampling.bilinear).astype("float32")
        scl = read_aligned(it.assets["scl"].href, crs, transform, w, h, Resampling.nearest)
        red = red_dn * rb.get("scale", 1e-4) + rb.get("offset", 0.0)
        nir = nir_dn * nb.get("scale", 1e-4) + nb.get("offset", 0.0)
        valid = (red_dn > 0) & (nir_dn > 0) & np.isin(scl, VALID_SCL) & ((nir + red) > 0)
        ndvi = np.full((h, w), np.nan, dtype="float32")
        ndvi[valid] = (nir[valid] - red[valid]) / (nir[valid] + red[valid])
        stack.append(ndvi)
        used.append(it.id)
    with np.errstate(all="ignore"):
        return np.nanmedian(np.stack(stack), axis=0), used


def colorize(anom: np.ndarray, lim: float = 0.4) -> np.ndarray:
    """Diverging red (loss) - white - green (gain), alpha 0 where no data."""
    t = np.clip(np.nan_to_num(anom, nan=0.0) / lim, -1, 1)
    r = np.where(t < 0, 255, 255 * (1 - t))
    g = np.where(t < 0, 255 * (1 + t), 255)
    b = 255 * (1 - np.abs(t))
    a = np.where(np.isnan(anom), 0, 200)
    return np.stack([r, g, b, a]).astype("uint8")


def main() -> None:
    t0 = time.time()
    inp = json.loads(os.environ["INPUT_JSON"])
    out_bucket, out_key = s3_split(os.environ["OUTPUT_PREFIX"].rstrip("/"))
    bbox = [float(v) for v in str(inp["bbox"]).split(",")]
    threshold = float(inp.get("threshold", 0.15))
    max_scenes = int(inp.get("maxScenes", 3))
    max_cloud = float(inp.get("maxCloudCover", 20))

    lon_c = (bbox[0] + bbox[2]) / 2
    crs = f"EPSG:{32600 + int((lon_c + 180) // 6) + 1}"
    minx, miny, maxx, maxy = transform_bounds("EPSG:4326", crs, *bbox)
    minx, maxy = math.floor(minx / 10) * 10, math.ceil(maxy / 10) * 10
    w, h = math.ceil((maxx - minx) / 10), math.ceil((maxy - miny) / 10)
    transform = from_origin(minx, maxy, 10, 10)

    catalog = Client.open(inp.get("stacApi", "https://earth-search.aws.element84.com/v1"))

    def search(period: str):
        return list(catalog.search(
            collections=[inp.get("collection", "sentinel-2-l2a")], bbox=bbox, datetime=period,
            query={"eo:cloud_cover": {"lt": max_cloud}},
            sortby=[{"field": "properties.eo:cloud_cover", "direction": "asc"}],
            max_items=max_scenes).items())

    base_items, ana_items = search(inp["baselinePeriod"]), search(inp["analysisPeriod"])
    if not base_items or not ana_items:
        raise SystemExit(f"no scenes found (baseline={len(base_items)}, analysis={len(ana_items)})")
    t_disc = time.time()

    with rasterio.Env(CPL_VSIL_CURL_CHUNK_SIZE=1048576) as env:
        base, base_ids = composite(base_items, crs, transform, w, h)
        ana, ana_ids = composite(ana_items, crs, transform, w, h)
    anomaly = ana - base
    t_comp = time.time()

    s3 = boto3.client("s3")
    profile = {"driver": "GTiff", "width": w, "height": h, "count": 1, "dtype": "float32", "crs": crs,
               "transform": transform, "nodata": np.nan, "tiled": True, "blockxsize": 256, "blockysize": 256,
               "compress": "deflate"}
    with rasterio.MemoryFile() as mem:
        with mem.open(**profile) as dst:
            dst.write(anomaly.astype("float32"), 1)
            dst.build_overviews([2, 4, 8], Resampling.average)
        s3.put_object(Bucket=out_bucket, Key=f"{out_key}/anomaly.tif", Body=mem.read(),
                      ContentType="image/tiff; application=geotiff; profile=cloud-optimized")

    # Vigor-loss polygons: anomaly below -threshold, sieved to >= 0.5 ha (50 px).
    loss = np.nan_to_num(anomaly, nan=0.0) < -threshold
    sieved = sieve(loss.astype("uint8"), size=50)
    feats = []
    for geom, val in shapes(sieved, mask=sieved == 1, transform=transform):
        m = ~geometry_mask([geom], out_shape=(h, w), transform=transform)
        area_ha = float(m.sum()) * 100 / 1e4
        feats.append({"type": "Feature",
                      "properties": {"value": round(float(np.nanmean(anomaly[m])), 4), "areaHa": round(area_ha, 2)},
                      "geometry": transform_geom(crs, "EPSG:4326", geom)})
    feats.sort(key=lambda f: -f["properties"]["areaHa"])
    s3.put_object(Bucket=out_bucket, Key=f"{out_key}/exceedance.geojson",
                  Body=json.dumps({"type": "FeatureCollection", "features": feats[:500]}),
                  ContentType="application/geo+json")

    # Preview in EPSG:3857 so MapLibre image-source corners map exactly.
    w3, s3b, e3, n3 = transform_bounds(crs, "EPSG:3857", minx, maxy - h * 10, minx + w * 10, maxy)
    res = 10.0
    pw, ph = math.ceil((e3 - w3) / res), math.ceil((n3 - s3b) / res)
    pt = from_origin(w3, n3, res, res)
    a3857 = np.full((ph, pw), np.nan, dtype="float32")
    reproject(anomaly.astype("float32"), a3857, src_transform=transform, src_crs=crs, dst_transform=pt,
              dst_crs="EPSG:3857", resampling=Resampling.nearest, src_nodata=np.nan, dst_nodata=np.nan)
    buf = io.BytesIO()
    with rasterio.MemoryFile() as mem:
        with mem.open(driver="PNG", width=pw, height=ph, count=4, dtype="uint8") as dst:
            dst.write(colorize(a3857))
        buf.write(mem.read())
    s3.put_object(Bucket=out_bucket, Key=f"{out_key}/preview.png", Body=buf.getvalue(), ContentType="image/png")
    west, south, east, north = transform_bounds("EPSG:3857", "EPSG:4326", w3, n3 - ph * res, w3 + pw * res, n3)

    valid = ~np.isnan(anomaly)
    summary = {
        "process": "ndvi-anomaly",
        "bbox": bbox, "crs": crs, "gridSize": [w, h],
        "baselineScenes": base_ids, "analysisScenes": ana_ids,
        "validFraction": round(float(valid.mean()), 4),
        "meanNdviBaseline": round(float(np.nanmean(base)), 4),
        "meanNdviAnalysis": round(float(np.nanmean(ana)), 4),
        "meanAnomaly": round(float(np.nanmean(anomaly)), 4),
        "threshold": threshold,
        "lossAreaHa": round(sum(f["properties"]["areaHa"] for f in feats), 2),
        "lossPolygons": len(feats),
        "previewBounds": [[west, north], [east, north], [east, south], [west, south]],
        "timingS": {"discovery": round(t_disc - t0, 2), "readAndCompute": round(t_comp - t_disc, 2),
                    "total": round(time.time() - t0, 2)},
    }
    s3.put_object(Bucket=out_bucket, Key=f"{out_key}/summary.json", Body=json.dumps(summary, indent=2),
                  ContentType="application/json")
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
