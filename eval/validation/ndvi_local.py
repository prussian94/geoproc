"""NDVI validation + plausibility (thesis 5.4): independent local rasterio implementation vs the platform.

Independent of the worker: native-grid windowed reads (no WarpedVRT), own scale/offset handling, own SCL
upsampling, own median. Also reports SCL class shares and NDVI percentiles to judge the high mean NDVI.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import RAW_DIR, utcnow  # noqa: E402

import numpy as np  # noqa: E402
import rasterio  # noqa: E402
from pystac_client import Client  # noqa: E402
from rasterio.windows import from_bounds  # noqa: E402

WORK = Path(__file__).resolve().parent / "work"
SCL_NAMES = {0: "nodata", 1: "saturated", 2: "dark/shadow", 3: "cloud shadow", 4: "vegetation", 5: "bare soil",
             6: "water", 7: "unclassified", 8: "cloud medium", 9: "cloud high", 10: "cirrus", 11: "snow"}


def read_window(href: str, bounds, shape) -> np.ndarray:
    with rasterio.open(href) as src:
        win = from_bounds(*bounds, transform=src.transform)
        return src.read(1, window=win, out_shape=shape, boundless=True, fill_value=0,
                        resampling=rasterio.enums.Resampling.nearest)


def ndvi_scene(item, bounds, shape, scl_hist: dict) -> np.ndarray:
    bands = {}
    harmonized = bool(item.properties.get("earthsearch:boa_offset_applied"))
    for key in ("red", "nir"):
        rb = (item.assets[key].extra_fields.get("raster:bands") or [{}])[0]
        dn = read_window(item.assets[key].href, bounds, shape).astype("float64")
        bands[key] = (dn, dn * rb.get("scale", 1e-4) + (0.0 if harmonized else rb.get("offset", 0.0)))
    scl = read_window(item.assets["scl"].href, bounds, shape)  # 20 m -> 10 m by nearest (out_shape)
    for c, n in zip(*np.unique(scl, return_counts=True)):
        scl_hist[int(c)] = scl_hist.get(int(c), 0) + int(n)
    (rdn, red), (ndn, nir) = bands["red"], bands["nir"]
    ok = (rdn > 0) & (ndn > 0) & np.isin(scl, [4, 5, 6, 7]) & (red + nir > 0)
    out = np.full(shape, np.nan)
    out[ok] = (nir[ok] - red[ok]) / (nir[ok] + red[ok])
    return out


def main() -> None:
    d = WORK / "ndvi-default"
    summary = json.loads((d / "summary.json").read_text())
    with rasterio.open(d / "anomaly.tif") as a:
        plat = a.read(1).astype("float64")
        bounds, shape, crs = a.bounds, a.shape, a.crs
    cat = Client.open("https://earth-search.aws.element84.com/v1")
    comps, scl_hist, crs_match = {}, {}, True
    for period in ("baselineScenes", "analysisScenes"):
        items = list(cat.search(collections=["sentinel-2-l2a"], ids=summary[period]).items())
        assert len(items) == len(summary[period]), f"could not resolve {period}"
        stack = []
        for it in items:
            crs_match &= f"EPSG:{it.properties.get('proj:epsg')}" == crs.to_string()
            stack.append(ndvi_scene(it, bounds, shape, scl_hist))
        with np.errstate(all="ignore"):
            comps[period] = np.nanmedian(np.stack(stack), axis=0)
    ref = comps["analysisScenes"] - comps["baselineScenes"]

    both = ~np.isnan(plat) & ~np.isnan(ref)
    diff = plat[both] - ref[both]
    total_scl = sum(scl_hist.values())
    base = comps["baselineScenes"]
    result = {
        "at": utcnow(), "jobId": json.loads((WORK / "cases.json").read_text())["ndvi-default"]["jobId"],
        "bbox": summary["bbox"], "crs": crs.to_string(), "itemCrsMatchesGrid": bool(crs_match),
        "validPlatform": round(float((~np.isnan(plat)).mean()), 4),
        "validReference": round(float((~np.isnan(ref)).mean()), 4),
        "validMaskAgreement": round(float((np.isnan(plat) == np.isnan(ref)).mean()), 4),
        "pixelsCompared": int(both.sum()),
        "maxAbsDiff": round(float(np.abs(diff).max()), 6), "rmse": round(float(np.sqrt((diff ** 2).mean())), 6),
        "pearsonR": round(float(np.corrcoef(plat[both], ref[both])[0, 1]), 6),
        "meanNdviBaseline": {"platform": summary["meanNdviBaseline"], "reference": round(float(np.nanmean(base)), 4)},
        "meanNdviAnalysis": {"platform": summary["meanNdviAnalysis"],
                             "reference": round(float(np.nanmean(comps["analysisScenes"])), 4)},
        "baselineNdviPercentiles": {p: round(float(np.nanpercentile(base, p)), 3) for p in (5, 25, 50, 75, 95)},
        "baselineShareNdviBelow0.3": round(float(np.nanmean(base < 0.3)), 4),
        "baselineShareNdviAbove1": round(float(np.nanmean(base > 1)), 4),
        "sclShares": {SCL_NAMES[k]: round(v / total_scl, 4) for k, v in sorted(scl_hist.items())},
    }
    print(json.dumps(result, indent=2))
    (RAW_DIR.parent / "validation-ndvi.json").write_text(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
