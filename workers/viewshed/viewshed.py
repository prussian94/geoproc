"""Viewshed process package (military case, thesis 5.2).

Contract (Ch. 3.4): INPUT_JSON, OUTPUT_PREFIX (s3://bucket/jobs/<id>), job-scoped AWS env credentials.
Reads only the DEM window around the observer (/vsis3 range reads), computes the viewshed in UTM,
writes viewshed.tif (COG), preview.png (EPSG:3857 RGBA overlay) and summary.json.
"""
import json
import math
import os
import subprocess
import sys
import time

from osgeo import gdal, osr

gdal.UseExceptions()


def vsis3(uri: str) -> str:
    # Non-S3 paths pass through so the same image runs locally (platform-overhead baseline, 5.6.1).
    return "/vsis3/" + uri.removeprefix("s3://") if uri.startswith("s3://") else uri


def write_text(uri: str, text: str) -> None:
    f = gdal.VSIFOpenL(vsis3(uri), "wb")
    data = text.encode()
    gdal.VSIFWriteL(data, 1, len(data), f)
    gdal.VSIFCloseL(f)


def transform(x: float, y: float, src_epsg: int, dst_epsg: int) -> tuple[float, float]:
    s, d = osr.SpatialReference(), osr.SpatialReference()
    s.ImportFromEPSG(src_epsg)
    d.ImportFromEPSG(dst_epsg)
    for sr in (s, d):
        sr.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    px, py, _ = osr.CoordinateTransformation(s, d).TransformPoint(x, y)
    return px, py


class InputError(Exception):
    """Inputs that cannot produce a valid viewshed; reported to the user via error.json (exit 2)."""


def check_dem_covers(dem_path: str, lon: float, lat: float, dlon: float, dlat: float) -> None:
    """Rejects an observer outside the DEM, on a no-data cell, or a radius window that leaves the DEM.
    (Without this, gdal.Warp fills the missing window with 0 and the 'viewshed' of a flat plane is reported.)"""
    ds = gdal.Open(dem_path)
    gt, w, h = ds.GetGeoTransform(), ds.RasterXSize, ds.RasterYSize
    srs = ds.GetSpatialRef()
    wgs84 = osr.SpatialReference()
    wgs84.ImportFromEPSG(4326)
    for sr in (srs, wgs84):
        sr.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    to_wgs = osr.CoordinateTransformation(srs, wgs84)
    corners = [to_wgs.TransformPoint(gt[0] + gt[1] * c + gt[2] * r, gt[3] + gt[4] * c + gt[5] * r)[:2]
               for c, r in ((0, 0), (w, 0), (0, h), (w, h))]
    minx, maxx = min(p[0] for p in corners), max(p[0] for p in corners)
    miny, maxy = min(p[1] for p in corners), max(p[1] for p in corners)
    extent = f"{minx:.3f}..{maxx:.3f} E, {miny:.3f}..{maxy:.3f} N"
    if not (minx <= lon <= maxx and miny <= lat <= maxy):
        raise InputError(f"observer ({lon}, {lat}) is outside the DEM extent ({extent}); "
                         "set observerLon/observerLat inside the DEM")
    if lon - dlon < minx or lon + dlon > maxx or lat - dlat < miny or lat + dlat > maxy:
        raise InputError(f"the radius around the observer ({lon}, {lat}) extends beyond the DEM extent ({extent}); "
                         "reduce the radius or move the observer away from the DEM edge")
    x, y, _ = osr.CoordinateTransformation(wgs84, srs).TransformPoint(lon, lat)
    inv = gdal.InvGeoTransform(gt)
    col, row = int(inv[0] + inv[1] * x + inv[2] * y), int(inv[3] + inv[4] * x + inv[5] * y)
    band = ds.GetRasterBand(1)
    nodata = band.GetNoDataValue()
    value = band.ReadAsArray(min(col, w - 1), min(row, h - 1), 1, 1)[0][0]
    if nodata is not None and (value == nodata or (math.isnan(nodata) and math.isnan(value))):
        raise InputError(f"the DEM has no data at the observer ({lon}, {lat})")


def main() -> None:
    t0 = time.time()
    inp = json.loads(os.environ["INPUT_JSON"])
    out = os.environ["OUTPUT_PREFIX"].rstrip("/")
    lon, lat = float(inp["observerLon"]), float(inp["observerLat"])
    height = float(inp.get("observerHeight", 2.0))
    radius = float(inp.get("radius", 10000.0))
    dem = inp["dem"]

    zone = int((lon + 180) // 6) + 1
    utm = (32600 if lat >= 0 else 32700) + zone
    dlat = radius / 111_320 * 1.05
    dlon = radius / (111_320 * math.cos(math.radians(lat))) * 1.05
    check_dem_covers(vsis3(dem), lon, lat, dlon / 1.05, dlat / 1.05)

    # Windowed read: only the COG blocks covering the radius are fetched (range requests, H2).
    gdal.Warp("/tmp/dem_utm.tif", vsis3(dem), dstSRS=f"EPSG:{utm}",
              outputBounds=(lon - dlon, lat - dlat, lon + dlon, lat + dlat), outputBoundsSRS="EPSG:4326",
              xRes=30, yRes=30, resampleAlg="bilinear", format="GTiff")
    t_data = time.time()

    ox, oy = transform(lon, lat, 4326, utm)
    subprocess.run(["gdal_viewshed", "-ox", str(ox), "-oy", str(oy), "-oz", str(height), "-tz", "0",
                    "-md", str(radius), "-vv", "255", "-iv", "0", "-ov", "1", "-f", "GTiff",
                    "/tmp/dem_utm.tif", "/tmp/viewshed.tif"], check=True)

    ds = gdal.Open("/tmp/viewshed.tif")
    hist = ds.GetRasterBand(1).GetHistogram(min=-0.5, max=255.5, buckets=256, include_out_of_range=0, approx_ok=0)
    visible, invisible = hist[255], hist[0]
    gt = ds.GetGeoTransform()
    px, py = int((ox - gt[0]) / gt[1]), int((oy - gt[3]) / gt[5])
    observer_visible = ds.GetRasterBand(1).ReadRaster(px, py, 1, 1) == b"\xff"
    ds = None
    t_comp = time.time()

    gdal.Translate(vsis3(f"{out}/viewshed.tif"), "/tmp/viewshed.tif", format="COG",
                   creationOptions=["COMPRESS=DEFLATE", "OVERVIEWS=AUTO"])

    # Preview overlay: EPSG:3857 so MapLibre image-source corners map exactly.
    gdal.Warp("/tmp/vs3857.tif", "/tmp/viewshed.tif", dstSRS="EPSG:3857", resampleAlg="near", dstNodata=1)
    with open("/tmp/colors.txt", "w") as f:
        f.write("255 255 140 0 170\n0 30 40 110 120\n1 0 0 0 0\nnv 0 0 0 0\n")
    gdal.DEMProcessing("/tmp/rgba.tif", "/tmp/vs3857.tif", "color-relief", colorFilename="/tmp/colors.txt",
                       addAlpha=True, colorSelection="nearest_color_entry")
    gdal.Translate(vsis3(f"{out}/preview.png"), "/tmp/rgba.tif", format="PNG")
    p = gdal.Open("/tmp/vs3857.tif")
    g = p.GetGeoTransform()
    west, north = transform(g[0], g[3], 3857, 4326)
    east, south = transform(g[0] + g[1] * p.RasterXSize, g[3] + g[5] * p.RasterYSize, 3857, 4326)
    p = None

    summary = {
        "process": "viewshed",
        "observer": {"lon": lon, "lat": lat, "heightM": height},
        "radiusM": radius,
        "crs": f"EPSG:{utm}",
        "visibleCells": visible,
        "invisibleCells": invisible,
        "visibleFraction": round(visible / max(visible + invisible, 1), 4),
        "visibleAreaKm2": round(visible * 30 * 30 / 1e6, 3),
        "observerVisible": observer_visible,
        "previewBounds": [[west, north], [east, north], [east, south], [west, south]],
        "timingS": {"dataRead": round(t_data - t0, 2), "compute": round(t_comp - t_data, 2),
                    "total": round(time.time() - t0, 2)},
    }
    write_text(f"{out}/summary.json", json.dumps(summary, indent=2))
    print(json.dumps(summary))
    return summary


def report_error(message: str) -> None:
    """Platform convention: a failing worker may leave OUTPUT_PREFIX/error.json; it becomes statusInfo.message."""
    try:
        write_text(f"{os.environ['OUTPUT_PREFIX'].rstrip('/')}/error.json", json.dumps({"message": message[:500]}))
    except Exception as e:  # the exit code still reports the failure
        print(f"could not write error.json: {e}", file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except InputError as e:
        print(f"input error: {e}", file=sys.stderr)
        report_error(str(e))
        sys.exit(2)
    except Exception as e:
        report_error(f"viewshed failed: {type(e).__name__}: {e}")
        raise
