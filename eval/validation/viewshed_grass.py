"""Viewshed validation: platform (gdal_viewshed) vs GRASS r.viewshed on the identical DEM grid (thesis 5.2).

Per case: (1) run the same worker image locally to reproduce the UTM DEM window and a local viewshed
(cloud-vs-local determinism); (2) run GRASS r.viewshed (Docker) with equivalent curvature/refraction;
(3) cell agreement and Cohen's kappa within the platform's in-range mask.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import RAW_DIR, Stack, utcnow  # noqa: E402  (first: sanitizes PROJ/GDAL env)

import numpy as np  # noqa: E402
import rasterio  # noqa: E402
from rasterio.warp import transform as warp_transform  # noqa: E402

WORK = Path(__file__).resolve().parent / "work"
REPO = Path(__file__).resolve().parents[2]
GRASS_IMAGE = "osgeo/grass-gis:releasebranch_8_4-ubuntu"
DEM_NAME = "Copernicus_DSM_COG_10_N40_00_E026_00_DEM.tif"
# gdal_viewshed's default curvature coefficient 0.85714 = 1 - 1/7, i.e. curvature with refraction k = 1/7.
REFRACTION = 0.14286


def kappa(a: np.ndarray, b: np.ndarray) -> float:
    po = float((a == b).mean())
    pe = float(a.mean() * b.mean() + (1 - a.mean()) * (1 - b.mean()))
    return (po - pe) / (1 - pe) if pe < 1 else 1.0


def run(cmd: list[str]) -> None:
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError(f"{cmd[:4]} failed: {p.stderr[-1500:]}")


def main() -> None:
    image = f"{Stack()['WorkerRepoUri']}:viewshed"
    cases = json.loads((WORK / "cases.json").read_text())
    results = []
    for case, meta in cases.items():
        if meta["process"] != "viewshed":
            continue
        d = WORK / case
        (d / "local").mkdir(exist_ok=True)
        platform_summary = json.loads((d / "summary.json").read_text())
        inputs = {"observerLon": platform_summary["observer"]["lon"], "observerLat": platform_summary["observer"]["lat"],
                  "observerHeight": platform_summary["observer"]["heightM"], "radius": platform_summary["radiusM"],
                  "dem": f"/data/{DEM_NAME}"}
        run(["docker", "run", "--rm", "--entrypoint", "sh", "-v", f"{REPO / '.cache' / 'dem'}:/data:ro",
             "-v", f"{d / 'local'}:/out", "-e", f"INPUT_JSON={json.dumps(inputs)}", "-e", "OUTPUT_PREFIX=/out",
             image, "-c", "python3 /app/viewshed.py > /dev/null && cp /tmp/dem_utm.tif /out/dem_utm.tif"])

        epsg = int(platform_summary["crs"].split(":")[1])
        xs, ys = warp_transform("EPSG:4326", f"EPSG:{epsg}", [inputs["observerLon"]], [inputs["observerLat"]])
        grass = (
            "r.in.gdal input=/w/local/dem_utm.tif output=dem --quiet && g.region raster=dem && "
            f"r.viewshed input=dem output=vs coordinates={xs[0]},{ys[0]} observer_elevation={inputs['observerHeight']} "
            f"target_elevation=0 max_distance={inputs['radius']} refraction_coeff={REFRACTION} -c -r -b --quiet && "
            "r.out.gdal input=vs output=/w/grass_viewshed.tif format=GTiff type=Byte nodata=254 --quiet --overwrite"
        )
        run(["docker", "run", "--rm", "-v", f"{d}:/w", GRASS_IMAGE, "grass", "--tmp-project", f"EPSG:{epsg}",
             "--exec", "bash", "-c", grass])

        with rasterio.open(d / "viewshed.tif") as p, rasterio.open(d / "local" / "viewshed.tif") as l, \
                rasterio.open(d / "grass_viewshed.tif") as g:
            # gdal_viewshed crops to the radius; GRASS keeps the full DEM grid. Same lattice, so window it.
            col = (p.transform.c - g.transform.c) / g.transform.a
            row = (p.transform.f - g.transform.f) / g.transform.e
            assert abs(col - round(col)) < 1e-6 and abs(row - round(row)) < 1e-6, "lattices differ"
            win = rasterio.windows.Window(round(col), round(row), p.width, p.height)
            pv, lv, gv = p.read(1), l.read(1), g.read(1, window=win)
        in_range = (pv != 1) & (gv != 254)
        plat_vis = (pv[in_range] == 255).astype(np.uint8)
        grass_vis = (gv[in_range] == 1).astype(np.uint8)
        cm = {f"{a}{b}": int(((plat_vis == a) & (grass_vis == b)).sum()) for a in (0, 1) for b in (0, 1)}
        r = {
            "case": case, "jobId": meta["jobId"], "observer": inputs, "crs": platform_summary["crs"],
            "cellsCompared": int(in_range.sum()),
            "agreement": round(float((plat_vis == grass_vis).mean()), 4),
            "kappa": round(kappa(plat_vis, grass_vis), 4),
            "visibleKm2Platform": round(plat_vis.sum() * 900 / 1e6, 3),
            "visibleKm2Grass": round(grass_vis.sum() * 900 / 1e6, 3),
            "confusion(platform,grass)": cm,
            "cloudEqualsLocal": bool(np.array_equal(pv, lv)),
        }
        results.append(r)
        print(json.dumps(r))
    out = RAW_DIR.parent / "validation-viewshed.json"
    out.write_text(json.dumps({"at": utcnow(), "reference": f"GRASS r.viewshed ({GRASS_IMAGE})",
                               "refraction": REFRACTION, "cases": results}, indent=2))


if __name__ == "__main__":
    main()
