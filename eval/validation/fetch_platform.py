"""Run the validation cases on the platform and download their outputs (thesis 5.2-5.4 validation).

Outputs land in eval/validation/work/<case>/ (gitignored); job ids in eval/validation/work/cases.json.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import Api, Stack, wait_all  # noqa: E402

WORK = Path(__file__).resolve().parent / "work"
CASES = {
    # The process default observer: valley floor near Kocadere (DEM 71.2 m). It was mislabelled "Chunuk Bair"
    # until 2026-12-06; the summit is the separate case below.
    "viewshed-kocadere-valley": ("viewshed", {"observerLon": 26.3236, "observerLat": 40.2342}),
    # Chunuk Bair: coordinate of the en.wikipedia "Battle of Chunuk Bair" article (40.252000 N, 26.308500 E);
    # DEM 265.9 m there. Added 2026-12-06.
    "viewshed-chunuk-bair": ("viewshed", {"observerLon": 26.3085, "observerLat": 40.2520}),
    "viewshed-eceabat": ("viewshed", {"observerLon": 26.3570, "observerLat": 40.1840}),
    "viewshed-kepez": ("viewshed", {"observerLon": 26.4500, "observerLat": 40.1000}),
    "vessel-default": ("vessel-density", {}),
    "ndvi-default": ("ndvi-anomaly", {}),
}


def main() -> None:
    api = Api(Stack())
    only = set(sys.argv[1:]) or set(CASES)
    subs = {}
    for case, (proc, inputs) in CASES.items():
        if case in only:
            subs[case] = api.execute(proc, inputs)[0]["jobID"]
    jobs = wait_all(api, list(subs.values()), timeout_s=1200)
    index = json.loads((WORK / "cases.json").read_text()) if (WORK / "cases.json").exists() else {}
    for case, jid in subs.items():
        if jobs[jid]["status"] != "successful":
            print(case, "FAILED", jobs[jid].get("failureCode"))
            continue
        d = WORK / case
        d.mkdir(parents=True, exist_ok=True)
        for name, out in api.results(jid).items():
            ext = {"image/png": "png", "application/json": "json", "application/geo+json": "geojson"}.get(
                out["type"], "tif")
            (d / f"{name}.{ext}").write_bytes(requests.get(out["href"], timeout=300).content)
        index[case] = {"jobId": jid, "process": CASES[case][0], "inputs": CASES[case][1]}
        print(case, "ok", jid)
    (WORK / "cases.json").write_text(json.dumps(index, indent=2))


if __name__ == "__main__":
    main()
