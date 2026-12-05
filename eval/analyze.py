"""Phase 6 analysis: raw JSONL -> Ch. 5 tables, figures and hypothesis verdicts (thesis 5.6.1-5.6.5).

  uv run analyze.py        writes eval/results/analysis.json, eval/results/tables.md, eval/results/fig-*.png
Statistics: median + IQR (latency distributions are skewed); predictions from Ch. 3.11 models.
"""
from __future__ import annotations

import glob
import json
import math
import random
import statistics as st
from collections import defaultdict
from pathlib import Path

import common  # noqa: F401  (sanitizes PROJ/GDAL env before rasterio)
from common import RAW_DIR, session

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

RES = RAW_DIR.parent
TOL = 0.25  # +/-25 % acceptance band of H1 and H3


# ------------------------------------------------------------------ loading
def load(prefix: str) -> list[dict]:
    rows = []
    for f in sorted(glob.glob(str(RAW_DIR / f"{prefix}-*.jsonl"))):
        rows += [json.loads(line) for line in Path(f).read_text(encoding="utf-8").splitlines() if line.strip()]
    return rows


def q(values: list[float]) -> dict:
    v = sorted(float(x) for x in values if x is not None)
    if not v:
        return {"n": 0}
    p = np.percentile(v, [25, 50, 75, 95])
    g = lambda x: float(f"{float(x):.6g}")  # significant digits: seconds and sub-cent USD alike
    return {"n": len(v), "median": g(p[1]), "iqr": [g(p[0]), g(p[2])], "p95": g(p[3]), "min": g(v[0]), "max": g(v[-1])}


def prices() -> dict:
    snap = json.loads(sorted(RES.glob("pricing-*.json"))[-1].read_text())
    flat = {"capturedOn": snap["capturedOn"]}
    for svc in snap["services"].values():
        for name, v in svc.get("prices", {}).items():
            if v["tiers"]:
                flat[name] = v["tiers"][0]["usd"]
    return flat


# ------------------------------------------------------------------ cost model (Eq. 3.2)
def fargate_cost(billed_s: float, vcpu: float, gb: float, p: dict, ipv4: bool = True) -> float:
    rate_h = p["fargate_vcpu_hour"] * vcpu + p["fargate_gb_hour"] * gb + (p["public_ipv4_hour"] if ipv4 else 0)
    return rate_h * billed_s / 3600


def lambda_cost(billed_ms: float, mem_mb: float, p: dict) -> float:
    return p["lambda_request"] + p["lambda_gb_second_x86"] * (mem_mb / 1024) * billed_ms / 1000


def crossover(p: dict, vcpu: float, gb: float, mem_mb: float, fargate_overhead_s: float, faas_overhead_s: float) -> float:
    """t* (s of useful work) where C_FaaS(t + o_faas) = C_CaaS(max(60, t + o_caas)); bisection."""
    def diff(t):
        return lambda_cost((t + faas_overhead_s) * 1000, mem_mb, p) - fargate_cost(max(60.0, t + fargate_overhead_s), vcpu, gb, p)
    lo, hi = 0.0, 3600.0
    if diff(lo) > 0:
        return 0.0
    for _ in range(100):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if diff(mid) < 0 else (lo, mid)
    return round(lo, 2)


# ------------------------------------------------------------------ E1 latency decomposition
TERMS = ["T_queue", "T_launch", "T_prov", "T_container", "T_persist"]


def e1(out: dict, md: list[str]) -> None:
    rows = [r for r in load("e1-latency") if r.get("kind") == "job" and r["status"] == "successful"]
    by = defaultdict(list)
    for r in rows:
        by[r["case"]].append(r)
    res = {}
    for case, rs in sorted(by.items()):
        res[case] = {t: q([r["terms"].get(t) for r in rs]) for t in TERMS + ["T_job", "T_prov_pull", "T_data", "T_comp",
                                                                                  "T_api_client_to_submit", "fargate_billed_s"]}
        tj = [r["terms"]["T_job"] for r in rs]
        tp = [r["terms"]["T_prov"] for r in rs]
        res[case]["provShareOfJob"] = q([a / b for a, b in zip(tp, tj) if a and b])
    local = [r for r in load("e5-local") if r.get("kind") == "local" and r["exit"] == 0]
    res["local-viewshed"] = {"wallS": q([r["wallS"] for r in local]),
                             "workerTotal": q([r["summary"]["timingS"]["total"] for r in local])}
    if "viewshed-10km" in res and local:
        cloud = res["viewshed-10km"]["T_job"]["median"]
        res["viewshedPlatformOverhead"] = {"cloudMedianS": cloud, "localMedianS": res["local-viewshed"]["wallS"]["median"],
                                           "ratio": round(cloud / res["local-viewshed"]["wallS"]["median"], 1)}
    out["E1"] = res

    md.append("## Table 5.x - Latency decomposition (Eq. 3.1), scenario 1, median [IQR] s\n")
    md.append("| case | n | T_queue | T_launch | T_prov | T_container | T_persist | **T_job** | T_prov share |")
    md.append("|---|---|---|---|---|---|---|---|---|")
    for case, v in res.items():
        if "T_job" not in v:
            continue
        cell = lambda t: f"{v[t]['median']} [{v[t]['iqr'][0]}-{v[t]['iqr'][1]}]" if v[t].get("n") else "-"
        md.append(f"| {case} | {v['T_job']['n']} | " + " | ".join(cell(t) for t in TERMS) +
                  f" | **{cell('T_job')}** | {v['provShareOfJob'].get('median')} |")
    if "viewshedPlatformOverhead" in res:
        o = res["viewshedPlatformOverhead"]
        md.append(f"\nLocal baseline (same viewshed image, local Docker): median {o['localMedianS']} s vs "
                  f"{o['cloudMedianS']} s end-to-end on the platform (x{o['ratio']}).\n")

    cases = [c for c in res if "T_job" in res[c]]
    if cases:
        fig, ax = plt.subplots(figsize=(7, 3.2))
        left = np.zeros(len(cases))
        for t in TERMS:
            vals = np.array([res[c][t].get("median") or 0 for c in cases])
            ax.barh(cases, vals, left=left, label=t)
            left += vals
        ax.set_xlabel("seconds (median)")
        ax.legend(fontsize=7, ncol=5, loc="lower center", bbox_to_anchor=(0.5, 1.0))
        fig.tight_layout()
        fig.savefig(RES / "fig-latency-decomposition.png", dpi=200)


# ------------------------------------------------------------------ H1
def h1(out: dict, md: list[str], p: dict) -> None:
    rows = load("e3-h1")
    faas = [r for r in rows if r.get("kind") == "faas" and not r.get("functionError")]
    jobs = [r for r in rows if r.get("kind") == "job" and r["status"] == "successful"]
    api = [r for r in rows if r.get("kind") == "faas-api"]
    env = next((r for r in rows if r.get("kind") == "environment"), {})
    res_req = ((env.get("processes") or {}).get("vessel-density") or {}).get("resources") or {}
    vcpu, gb = float(res_req.get("coresMin", 1)), float(res_req.get("ramMin", 4096)) / 1024
    mem_mb = next((r["report"].get("Memory Size") for r in faas if r["report"].get("Memory Size")), 3008)
    res = {"fargate": {"vcpu": vcpu, "gb": gb}, "lambdaMemoryMb": mem_mb, "workloads": {}}
    overheads_f, overheads_l = [], []
    for wl in sorted({r["workload"] for r in faas}):
        fr = [r for r in jobs if r.get("workload") == wl]
        fb = [r["terms"]["fargate_billed_s"] for r in fr if r["terms"].get("fargate_billed_s")]
        fc = [r["terms"]["T_container"] for r in fr if r["terms"].get("T_container")]
        fwork = [r["summary"].get("timingS", {}).get("total") for r in fr]
        for r in fr:
            t = r["timestamps"]
            if t.get("tPullStart") and t.get("tTaskStopped"):
                raw = common.ts(t["tTaskStopped"]) - common.ts(t["tPullStart"])
                work = (r["summary"].get("timingS") or {}).get("total")
                if work:
                    overheads_f.append(raw - work)
        entry = {"fargateBilledS": q(fb), "fargateContainerS": q(fc), "fargateWorkS": q(fwork),
                 "fargateCostUsd": q([fargate_cost(b, vcpu, gb, p) for b in fb])}
        for temp in ("cold", "warm"):
            lr = [r for r in faas if r["workload"] == wl and r["start"] == temp]
            billed = [r["report"].get("Billed Duration") for r in lr]
            work = [(r.get("summary") or {}).get("timingS", {}).get("total") for r in lr]
            for r, w in zip(lr, work):
                if w and r["report"].get("Billed Duration"):
                    overheads_l.append((r["report"]["Billed Duration"] / 1000 - w, temp))
            entry[f"lambda_{temp}"] = {"billedMs": q(billed), "workS": q(work), "initMs": q([r["report"].get("Init Duration") for r in lr]),
                                       "maxMemMb": q([r["report"].get("Max Memory Used") for r in lr]),
                                       "costUsd": q([lambda_cost(b, mem_mb, p) for b in billed if b])}
        cf = entry["fargateCostUsd"].get("median")
        cl = entry["lambda_cold"]["costUsd"].get("median")
        cw = entry["lambda_warm"]["costUsd"].get("median")
        entry["cheaper"] = {"cold": "FaaS" if cl and cf and cl < cf else "CaaS",
                            "warm": "FaaS" if cw and cf and cw < cf else "CaaS"}
        res["workloads"][wl] = entry

    # Prediction: design-time parameters (published prices; FaaS overhead 0; CaaS overhead = median T_prov
    # from E1 as the billed pull+start share). Measured: overheads observed in this experiment.
    e1prov = (out.get("E1", {}).get("vessel-24h-2km", {}).get("T_prov") or {}).get("median") or 20.0
    t_pred = crossover(p, vcpu, gb, mem_mb, fargate_overhead_s=e1prov, faas_overhead_s=0.0)
    o_f = st.median(overheads_f) if overheads_f else e1prov
    o_l_cold = st.median([o for o, t in overheads_l if t == "cold"]) if overheads_l else 0.0
    o_l_warm = st.median([o for o, t in overheads_l if t == "warm"]) if overheads_l else 0.0
    t_meas_cold = crossover(p, vcpu, gb, mem_mb, o_f, o_l_cold)
    t_meas_warm = crossover(p, vcpu, gb, mem_mb, o_f, o_l_warm)
    within = lambda m: abs(m - t_pred) <= TOL * t_pred if t_pred else False
    res["crossover"] = {"predictedS": t_pred, "assumptions": {"caasOverheadS": e1prov, "faasOverheadS": 0.0},
                        "measuredColdS": t_meas_cold, "measuredWarmS": t_meas_warm,
                        "measuredOverheads": {"caasS": round(o_f, 2), "faasColdS": round(o_l_cold, 2), "faasWarmS": round(o_l_warm, 2)},
                        "withinTolCold": within(t_meas_cold), "withinTolWarm": within(t_meas_warm)}
    res["apiSyncWallS"] = q([r["wallS"] for r in api])
    out["H1"] = res

    md.append("\n## Table 5.y - RQ2/H1: vessel-density on CaaS (Fargate) vs FaaS (Lambda), median per job\n")
    md.append(f"Fargate {vcpu:g} vCPU / {gb:g} GB (60 s minimum, per-second); Lambda {mem_mb:g} MB (1 ms). Prices {p['capturedOn']}.\n")
    md.append("| workload | Fargate billed s | Fargate USD | Lambda cold ms (USD) | Lambda warm ms (USD) | cheaper cold/warm |")
    md.append("|---|---|---|---|---|---|")
    for wl, e in res["workloads"].items():
        md.append(f"| {wl} | {e['fargateBilledS'].get('median')} | {e['fargateCostUsd'].get('median'):.6f} | "
                  f"{e['lambda_cold']['billedMs'].get('median')} ({e['lambda_cold']['costUsd'].get('median'):.6f}) | "
                  f"{e['lambda_warm']['billedMs'].get('median')} ({e['lambda_warm']['costUsd'].get('median'):.6f}) | "
                  f"{e['cheaper']['cold']}/{e['cheaper']['warm']} |")
    c = res["crossover"]
    md.append(f"\nCrossover t*: predicted {c['predictedS']} s; measured {c['measuredColdS']} s (cold) / "
              f"{c['measuredWarmS']} s (warm) -> within +/-25 %: {c['withinTolCold']} / {c['withinTolWarm']}.\n")

    ts_ = np.linspace(1, 120, 240)
    fig, ax = plt.subplots(figsize=(6, 3.4))
    ax.plot(ts_, [fargate_cost(max(60, t + o_f), vcpu, gb, p) for t in ts_], label="CaaS model (measured overhead)")
    ax.plot(ts_, [lambda_cost((t + o_l_warm) * 1000, mem_mb, p) for t in ts_], label="FaaS model (warm)")
    ax.plot(ts_, [lambda_cost((t + o_l_cold) * 1000, mem_mb, p) for t in ts_], "--", label="FaaS model (cold)")
    for wl, e in res["workloads"].items():
        w = e["lambda_warm"]["workS"].get("median")
        if w:
            ax.scatter([w], [e["lambda_warm"]["costUsd"]["median"]], marker="o", color="C1", zorder=3)
            ax.scatter([w], [e["fargateCostUsd"]["median"]], marker="s", color="C0", zorder=3)
            ax.annotate(wl.split("-", 1)[0], (w, e["fargateCostUsd"]["median"]), fontsize=7)
    ax.axvline(t_pred, color="grey", lw=0.8, ls=":")
    ax.set_xlabel("useful work t (s)")
    ax.set_ylabel("USD per job")
    ax.legend(fontsize=7)
    fig.tight_layout()
    fig.savefig(RES / "fig-h1-crossover.png", dpi=200)


# ------------------------------------------------------------------ H2
def cog_prediction(jobs: list[dict]) -> dict:
    """Eq. 3.3 per AOI side: B(a) ~ sum over scenes/assets of B_meta + n_tiles(AOI) * s_avg."""
    import rasterio
    from pystac_client import Client
    from rasterio.warp import transform_bounds
    from rasterio.windows import from_bounds
    cat = Client.open("https://earth-search.aws.element84.com/v1")
    preds = {}
    for side in sorted({r["sideKm"] for r in jobs}):
        r = next(x for x in jobs if x["sideKm"] == side and x["summary"].get("baselineScenes"))
        ids = r["summary"]["baselineScenes"] + r["summary"]["analysisScenes"]
        bbox = [float(v) for v in r["inputs"]["bbox"].split(",")]
        b_range = b_full = 0
        for it in cat.search(collections=["sentinel-2-l2a"], ids=ids).items():
            for key in ("red", "nir", "scl"):
                href = it.assets[key].href
                with rasterio.open(href) as src:
                    size = int(__import__("requests").head(href, timeout=60).headers["Content-Length"])
                    bw, bh = src.block_shapes[0][1], src.block_shapes[0][0]
                    n_total = math.ceil(src.width / bw) * math.ceil(src.height / bh)
                    win = from_bounds(*transform_bounds("EPSG:4326", src.crs, *bbox), transform=src.transform)
                    c0, r0 = max(0, math.floor(win.col_off / bw)), max(0, math.floor(win.row_off / bh))
                    c1 = min(math.ceil(src.width / bw), math.ceil((win.col_off + win.width) / bw))
                    r1 = min(math.ceil(src.height / bh), math.ceil((win.row_off + win.height) / bh))
                    n_aoi = max(0, c1 - c0) * max(0, r1 - r0)
                    b_meta = 64 * 1024  # header/IFD read (GDAL initial range)
                    b_range += b_meta + n_aoi * size / n_total
                    b_full += size
        preds[side] = {"predictedRangeBytes": int(b_range), "fullBytes": int(b_full),
                       "aoiFraction": r["summary"].get("aoiFraction")}
    return preds


def h2(out: dict, md: list[str]) -> None:
    jobs = [r for r in load("e4-h2") if r.get("kind") == "job" and r["status"] == "successful"]
    if not jobs:
        return
    res = {}
    for mode in ("range", "full"):
        for side in sorted({r["sideKm"] for r in jobs if r["mode"] == mode}):
            rs = [r for r in jobs if r["mode"] == mode and r["sideKm"] == side]
            res[f"{mode}-{side}km"] = {"bytes": q([r["summary"].get("bytesReceived") for r in rs]),
                                       "T_data": q([r["terms"].get("T_data") for r in rs]),
                                       "T_job": q([r["terms"].get("T_job") for r in rs]),
                                       "aoiFraction": rs[0]["summary"].get("aoiFraction")}
    try:
        pred = cog_prediction([r for r in jobs if r["mode"] == "range"])
    except Exception as e:
        pred = {"error": str(e)}
    verdict = {}
    for side in sorted({r["sideKm"] for r in jobs if r["mode"] == "range"}):
        rng = res[f"range-{side}km"]["bytes"].get("median")
        full = res.get(f"full-{side}km", {}).get("bytes", {}).get("median") or \
            (pred.get(side, {}) if isinstance(pred, dict) else {}).get("fullBytes")
        tr = res[f"range-{side}km"]["T_data"].get("median")
        tf = res.get(f"full-{side}km", {}).get("T_data", {}).get("median")
        verdict[side] = {"aoiFraction": res[f"range-{side}km"]["aoiFraction"],
                         "bytesRatioFullOverRange": round(full / rng, 1) if full and rng else None,
                         "tDataRatioFullOverRange": round(tf / tr, 1) if tf and tr else None,
                         "predictedRangeBytes": (pred.get(side) or {}).get("predictedRangeBytes") if isinstance(pred, dict) else None,
                         "measuredRangeBytes": rng}
    out["H2"] = {"cases": res, "prediction": pred, "bySide": verdict,
                 "orderOfMagnitudeAtSmallestAoi": (verdict[min(verdict)]["bytesRatioFullOverRange"] or 0) >= 10}

    md.append("\n## Table 5.z - RQ3/H2: ndvi-anomaly input transfer, range reads vs full download (median)\n")
    md.append("| AOI side | a | range MB (Eq. 3.3 pred.) | full MB | bytes ratio | T_data range s | T_data full s | T_data ratio |")
    md.append("|---|---|---|---|---|---|---|---|")
    for side, v in verdict.items():
        fullmb = (res.get(f"full-{side}km", {}).get("bytes", {}).get("median"))
        md.append(f"| {side} km | {v['aoiFraction']} | {v['measuredRangeBytes'] / 1e6:.1f} "
                  f"({(v['predictedRangeBytes'] or 0) / 1e6:.1f}) | {fullmb / 1e6 if fullmb else float('nan'):.0f} | "
                  f"{v['bytesRatioFullOverRange']} | {res[f'range-{side}km']['T_data'].get('median')} | "
                  f"{res.get(f'full-{side}km', {}).get('T_data', {}).get('median', '-')} | {v['tDataRatioFullOverRange']} |")

    fig, ax = plt.subplots(figsize=(5.5, 3.4))
    a = [v["aoiFraction"] for v in verdict.values()]
    ax.loglog(a, [v["measuredRangeBytes"] / 1e6 for v in verdict.values()], "o-", label="range reads (measured)")
    if all(v["predictedRangeBytes"] for v in verdict.values()):
        ax.loglog(a, [v["predictedRangeBytes"] / 1e6 for v in verdict.values()], "x--", label="Eq. 3.3 prediction")
    fulls = [res[k]["bytes"]["median"] / 1e6 for k in res if k.startswith("full")]
    if fulls:
        ax.axhline(st.median(fulls), color="C3", ls=":", label="full-scene download (measured)")
    ax.set_xlabel("AOI fraction a")
    ax.set_ylabel("MB received per job")
    ax.legend(fontsize=7)
    fig.tight_layout()
    fig.savefig(RES / "fig-h2-bytes.png", dpi=200)


# ------------------------------------------------------------------ H3
def simulate(arrivals: list[float], service: float, c: int, retry: float | None, runs: int = 2000) -> list[float]:
    """Queue waits for given arrival times, c slots, deterministic service; retry=None -> FIFO fluid model,
    else over-cap messages re-poll every `retry` s from a random phase (the implemented admission control)."""
    waits = []
    for _ in range(runs if retry else 1):
        free = [0.0] * c
        pending = sorted((t, t + (random.uniform(0, retry) if retry else 0.0)) for t in arrivals)
        for arr, _ in pending:
            k = min(range(c), key=lambda i: free[i])
            start = max(arr, free[k])
            if retry and start > arr:
                start = arr + math.ceil((start - arr) / retry) * retry  # next poll after a slot frees
            free[k] = start + service
            waits.append(start - arr)
    return waits


def h3(out: dict, md: list[str]) -> None:
    rows = load("e2-concurrency")
    jobs = [r for r in rows if r.get("kind") == "job"]
    bursts = [r for r in rows if r.get("kind") == "burst"]
    res = {}
    # Slot occupancy = launch .. STOPPED (slot is released on STOPPED), from the level-10 runs.
    occ = [common.ts(r["timestamps"]["tTaskStopped"]) - common.ts(r["timestamps"]["tTaskStart"])
           for r in jobs if r.get("level") == 10 and r["timestamps"].get("tTaskStopped") and r["timestamps"].get("tTaskStart")]
    s_occ = st.median(occ) if occ else None
    for level in sorted({r["level"] for r in jobs}):
        lj = [r for r in jobs if r["level"] == level]
        meas_q = [r["terms"]["T_queue"] for r in lj if r["terms"].get("T_queue") is not None]
        entry = {"jobs": len(lj), "failed": sum(r["status"] != "successful" for r in lj),
                 "T_queue": q(meas_q), "T_job": q([r["terms"]["T_job"] for r in lj]),
                 "makespanS": q([b["makespanS"] for b in bursts if b["level"] == level]),
                 "submitSpanS": q([b["submitSpanS"] for b in bursts if b["level"] == level])}
        if s_occ:
            pred_fifo, pred_retry = [], []
            for rep in sorted({r["rep"] for r in lj}):
                rj = [r for r in lj if r["rep"] == rep]
                t0 = min(r["tClientSend"] for r in rj)
                arr = [r["tClientSend"] - t0 for r in rj]
                pred_fifo += simulate(arr, s_occ, 10, None)
                pred_retry += simulate(arr, s_occ, 10, 10.0, runs=200)
            entry["predicted"] = {"slotOccupancyS": round(s_occ, 2), "fifoFluid": q(pred_fifo), "withRetryPolling": q(pred_retry)}
            lam = level / max(entry["submitSpanS"].get("median") or 60, 1)
            entry["erlangC"] = {"lambdaPerS": round(lam, 3), "rho": round(lam * s_occ / 10, 2),
                                "applicable": lam * s_occ / 10 < 1}
            mp = entry["T_queue"].get("p95")
            for k in ("fifoFluid", "withRetryPolling"):
                pp = entry["predicted"][k].get("p95")
                entry["predicted"][k]["p95Within25pct"] = bool(mp is not None and pp and abs(mp - pp) <= TOL * pp)
        res[f"level-{level}"] = entry
    out["H3"] = res

    md.append("\n## Table 5.w - QA2/H3: concurrent submissions (viewshed), cap c = 10\n")
    md.append("| level | jobs | failed | T_queue median / p95 (s) | predicted p95 FIFO / retry-polling (s) | makespan median (s) | rho |")
    md.append("|---|---|---|---|---|---|---|")
    for k, v in res.items():
        pr = v.get("predicted", {})
        md.append(f"| {k} | {v['jobs']} | {v['failed']} | {v['T_queue'].get('median')} / {v['T_queue'].get('p95')} | "
                  f"{pr.get('fifoFluid', {}).get('p95')} / {pr.get('withRetryPolling', {}).get('p95')} | "
                  f"{v['makespanS'].get('median')} | {v.get('erlangC', {}).get('rho')} |")

    lv = [r for r in jobs if r["level"] == max((r["level"] for r in jobs), default=0)]
    if lv and "predicted" in res.get(f"level-{lv[0]['level']}", {}):
        fig, ax = plt.subplots(figsize=(5.5, 3.4))
        m = sorted(r["terms"]["T_queue"] for r in lv if r["terms"].get("T_queue") is not None)
        ax.plot(m, np.linspace(0, 1, len(m)), label="measured")
        for k, lab in (("fifoFluid", "FIFO fluid model"), ("withRetryPolling", "model with 10 s re-polling")):
            arrs = []
            for rep in sorted({r["rep"] for r in lv}):
                rj = [r for r in lv if r["rep"] == rep]
                t0 = min(r["tClientSend"] for r in rj)
                arrs += simulate([r["tClientSend"] - t0 for r in rj], s_occ, 10, None if k == "fifoFluid" else 10.0, runs=50)
            arrs.sort()
            ax.plot(arrs, np.linspace(0, 1, len(arrs)), "--", label=lab)
        ax.set_xlabel("queue wait T_queue (s)")
        ax.set_ylabel("CDF")
        ax.legend(fontsize=7)
        fig.tight_layout()
        fig.savefig(RES / "fig-h3-queue-cdf.png", dpi=200)


# ------------------------------------------------------------------ costs (5.6.4)
def costs(out: dict, md: list[str], p: dict) -> None:
    e1rows = [r for r in load("e1-latency") if r.get("kind") == "job" and r["status"] == "successful"]
    env = next((r for r in load("e1-latency") if r.get("kind") == "environment"), {})
    per = {}
    # Control-plane per async job: ~4 facade+manager+completion invocations, ~10 DynamoDB writes, ~4 reads,
    # 3 SQS requests, 1 HTTP API request + polling GETs (~6), ~5 S3 PUT + 1 LIST.
    ctrl = (8 * p["lambda_request"] + 8 * p["lambda_gb_second_x86"] * 0.25 * 0.2 + 10 * p["ddb_write_request_unit"]
            + 4 * p["ddb_read_request_unit"] + 3 * p.get("sqs_request", 4e-7) + 7 * p["http_api_request"]
            + 6 * p["s3_put_per_request"])
    for case in sorted({r["case"] for r in e1rows}):
        rs = [r for r in e1rows if r["case"] == case]
        proc = rs[0]["process"]
        rr = ((env.get("processes") or {}).get(proc) or {}).get("resources") or {}
        vcpu, gb = float(rr.get("coresMin", 1)), float(rr.get("ramMin", 2048)) / 1024
        billed = [r["terms"]["fargate_billed_s"] for r in rs if r["terms"].get("fargate_billed_s")]
        comp = [fargate_cost(b, vcpu, gb, p) for b in billed]
        per[case] = {"vcpu": vcpu, "gb": gb, "billedS": q(billed), "computeUsd": q(comp), "controlPlaneUsd": round(ctrl, 7),
                     "totalUsdMedian": round((q(comp).get("median") or 0) + ctrl, 6)}
    if "H1" in out:
        for wl, e in out["H1"]["workloads"].items():
            per[f"vessel-faas-{wl}-warm"] = {"totalUsdMedian": round((e["lambda_warm"]["costUsd"].get("median") or 0)
                                                                     + 2 * p["lambda_request"] + p["http_api_request"], 7)}
    # Idle monthly platform cost: storage-type charges only (no NAT, no load balancer, no idle compute).
    ecr = session.client("ecr")
    img_bytes = sum(d.get("imageSizeInBytes", 0) for page in ecr.get_paginator("describe_images").paginate(
        repositoryName="geoproc-workers") for d in page["imageDetails"])
    s3 = session.client("s3")
    data_bytes = sum(o["Size"] for page in s3.get_paginator("list_objects_v2").paginate(
        Bucket=common.Stack()["DataBucketName"]) for o in page.get("Contents", []))
    idle = {"ecrGb": round(img_bytes / 1e9, 2), "ecrUsd": round(img_bytes / 1e9 * p["ecr_storage_gb_month"], 3),
            "dataGb": round(data_bytes / 1e9, 3), "s3Usd": round(data_bytes / 1e9 * p["s3_standard_gb_month"], 4),
            "note": "Lambda, API Gateway, SQS, DynamoDB on-demand, Fargate: no charge when idle. Cognito, CloudFront, "
                    "CloudWatch within free tiers at prototype volume (not modeled)."}
    idle["totalUsdPerMonth"] = round(idle["ecrUsd"] + idle["s3Usd"], 3)
    out["costs"] = {"prices": p, "perJob": per, "idleMonthly": idle}

    md.append("\n## Table 5.v - Cost per analysis (median) and idle platform cost\n")
    md.append(f"Prices: AWS Price List, eu-north-1, captured {p['capturedOn']}. Fargate includes public IPv4 per task-hour.\n")
    md.append("| case | task | billed s | USD per job |")
    md.append("|---|---|---|---|")
    for case, v in per.items():
        task = f"{v['vcpu']:g} vCPU / {v['gb']:g} GB" if "vcpu" in v else "Lambda"
        md.append(f"| {case} | {task} | {v.get('billedS', {}).get('median', '-')} | {v['totalUsdMedian']:.6f} |")
    md.append(f"\nIdle: ECR {idle['ecrGb']} GB (${idle['ecrUsd']}/mo) + data {idle['dataGb']} GB (${idle['s3Usd']}/mo) "
              f"= **${idle['totalUsdPerMonth']}/month**.\n")


def main() -> None:
    p = prices()
    out, md = {}, ["# Phase 6 results (generated by eval/analyze.py - do not edit)\n"]
    for fn in (lambda: e1(out, md), lambda: h1(out, md, p), lambda: h2(out, md), lambda: h3(out, md),
               lambda: costs(out, md, p)):
        try:
            fn()
        except Exception as e:  # partial data during runs: report and continue
            md.append(f"\n> analysis step failed: {type(e).__name__}: {e}\n")
    for name in ("validation-viewshed.json", "validation-vessel.json", "validation-ndvi.json"):
        f = RES / name
        if f.exists():
            out[name.removesuffix(".json")] = json.loads(f.read_text())
    (RES / "analysis.json").write_text(json.dumps(out, indent=2, default=str))
    (RES / "tables.md").write_text("\n".join(md), encoding="utf-8")
    print("\n".join(md))


if __name__ == "__main__":
    main()
