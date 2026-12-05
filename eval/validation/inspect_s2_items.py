"""Inspect the Sentinel-2 items behind the NDVI default case: BOA offset metadata and raw DN statistics."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import common  # noqa: E402,F401  (sanitizes PROJ/GDAL env)

import numpy as np  # noqa: E402
import rasterio  # noqa: E402
from pystac_client import Client  # noqa: E402
from rasterio.windows import from_bounds  # noqa: E402

WORK = Path(__file__).resolve().parent / "work"
summary = json.loads((WORK / "ndvi-default" / "summary.json").read_text())
with rasterio.open(WORK / "ndvi-default" / "anomaly.tif") as a:
    bounds = a.bounds
cat = Client.open("https://earth-search.aws.element84.com/v1")
for it in cat.search(collections=["sentinel-2-l2a"], ids=summary["baselineScenes"] + summary["analysisScenes"]).items():
    p = it.properties
    rb = (it.assets["red"].extra_fields.get("raster:bands") or [{}])[0]
    with rasterio.open(it.assets["red"].href) as src:
        dn = src.read(1, window=from_bounds(*bounds, transform=src.transform))
    dn = dn[dn > 0]
    print(it.id, "| baseline", p.get("s2:processing_baseline"), "| boa_offset_applied",
          p.get("earthsearch:boa_offset_applied"), "| raster:bands", {k: rb.get(k) for k in ("scale", "offset")},
          "| red DN p1/p50/p99", np.percentile(dn, [1, 50, 99]).round(0).tolist())
