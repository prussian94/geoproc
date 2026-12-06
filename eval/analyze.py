"""Phase 6 analysis: raw JSONL -> Ch. 5 tables, figures and hypothesis verdicts (thesis 5.6.1-5.6.5).

  uv run analyze.py        writes eval/results/analysis.json, eval/results/tables.md, eval/results/fig-*.png
Statistics: median + IQR (latency distributions are skewed); predictions from Ch. 3.11 models.
"""
from __future__ import annotations

import datetime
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
    res["_samples"] = {"overheadsCaas": overheads_f, "overheadsFaas": overheads_l, "vcpu": vcpu, "gb": gb, "memMb": mem_mb}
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


# ------------------------------------------------------------------ H1 sensitivity (which terms does the agreement test?)
BILLING_REGIMES = {  # name -> (minimum billed s, rounding granularity s) for the container substrate
    "per-second, 60 s minimum (as measured)": (60.0, 1.0),
    "per-second, no minimum": (0.0, 1.0),
    "per-minute rounding, 60 s minimum": (60.0, 60.0),
}
FAAS_MAX_S = 900.0  # functions runtime maximum duration


def crossover_regime(p: dict, vcpu: float, gb: float, mem_mb: float, o_caas: float, o_faas: float,
                     min_s: float, gran_s: float) -> float | None:
    """Smallest useful work t (0.01 s steps) at which FaaS stops being cheaper; None if FaaS stays cheaper
    up to the functions runtime limit."""
    def caas(t):
        d = max(min_s, t + o_caas)
        return fargate_cost(math.ceil(d / gran_s - 1e-9) * gran_s, vcpu, gb, p)
    t = 0.0
    while t + o_faas <= FAAS_MAX_S:
        if lambda_cost((t + o_faas) * 1000, mem_mb, p) >= caas(t):
            return round(t, 2)
        t += 0.01
    return None


def h1_sensitivity(out: dict, md: list[str], p: dict) -> None:
    h = out["H1"]
    vcpu, gb, mem = h["fargate"]["vcpu"], h["fargate"]["gb"], h["lambdaMemoryMb"]
    c = h["crossover"]
    o_design, o_meas = c["assumptions"]["caasOverheadS"], c["measuredOverheads"]["caasS"]
    o_cold, o_warm = c["measuredOverheads"]["faasColdS"], c["measuredOverheads"]["faasWarmS"]
    res = {"inputs": {"designCaasOverheadS": o_design, "measuredCaasOverheadS": o_meas,
                      "faasColdOverheadS": o_cold, "faasWarmOverheadS": o_warm}, "regimes": {}}
    for name, (min_s, gran) in BILLING_REGIMES.items():
        pred = crossover_regime(p, vcpu, gb, mem, o_design, 0.0, min_s, gran)
        cold = crossover_regime(p, vcpu, gb, mem, o_meas, o_cold, min_s, gran)
        warm = crossover_regime(p, vcpu, gb, mem, o_meas, o_warm, min_s, gran)
        dev = lambda m: round(100 * (m - pred) / pred, 1) if (m is not None and pred) else None
        # sensitivity of t* to the container overhead: 0..60 s
        sweep = {o: crossover_regime(p, vcpu, gb, mem, float(o), o_warm, min_s, gran) for o in (0, 10, 20, 30, 40, 50)}
        res["regimes"][name] = {"predictedS": pred, "measuredColdS": cold, "measuredWarmS": warm,
                                "deviationColdPct": dev(cold), "deviationWarmPct": dev(warm),
                                "withinTol": all(d is not None and abs(d) <= 100 * TOL for d in (dev(cold), dev(warm))),
                                "tStarByCaasOverheadS": sweep}
    out["H1sensitivity"] = res
    md.append("\n## Table 5.y2 - H1 sensitivity: crossover t* (s) under container billing regimes\n")
    md.append(f"Container overhead: design-time {o_design} s, measured {o_meas} s; FaaS overhead cold {o_cold} s, warm {o_warm} s.\n")
    md.append("| billing regime | predicted t* | measured cold / warm | deviation cold / warm % | within +/-25 % | t* for overhead 0/10/20/30/40/50 s |")
    md.append("|---|---|---|---|---|---|")
    for name, v in res["regimes"].items():
        sw = "/".join(str(x) for x in v["tStarByCaasOverheadS"].values())
        md.append(f"| {name} | {v['predictedS']} | {v['measuredColdS']} / {v['measuredWarmS']} | "
                  f"{v['deviationColdPct']} / {v['deviationWarmPct']} | {v['withinTol']} | {sw} |")


# ------------------------------------------------------------------ E3b: H1 second clause (viewshed)
def h1_viewshed(out: dict, md: list[str], p: dict) -> None:
    rows = load("e3b-h1-viewshed")
    if not rows:
        return
    env = next((r for r in rows if r.get("kind") == "environment"), {})
    rr = ((env.get("processes") or {}).get("viewshed") or {}).get("resources") or {}
    vcpu, gb = float(rr.get("coresMin", 1)), float(rr.get("ramMin", 2048)) / 1024
    mem = next((r["memoryMb"] for r in rows if r.get("kind") == "faas-config"), 2048)
    faas = [r for r in rows if r.get("kind") == "faas" and not r.get("functionError")]
    jobs = [r for r in rows if r.get("kind") == "job" and r["status"] == "successful"]
    res = {"fargate": {"vcpu": vcpu, "gb": gb}, "lambdaMemoryMb": mem, "cases": {},
           "failedFaas": sum(1 for r in rows if r.get("kind") == "faas" and r.get("functionError"))}
    for case in sorted({r["case"] for r in faas} | {r["case"] for r in jobs}):
        fr = [r for r in jobs if r["case"] == case]
        fb = [r["terms"]["fargate_billed_s"] for r in fr if r["terms"].get("fargate_billed_s")]
        e = {"fargateBilledS": q(fb), "fargateCostUsd": q([fargate_cost(b, vcpu, gb, p) for b in fb]),
             "fargateWorkS": q([(r["summary"].get("timingS") or {}).get("total") for r in fr]),
             "fargateTjobS": q([r["terms"].get("T_job") for r in fr])}
        for temp in ("cold", "warm"):
            lr = [r for r in faas if r["case"] == case and r["start"] == temp]
            billed = [r["report"].get("Billed Duration") for r in lr]
            e[f"lambda_{temp}"] = {"billedMs": q(billed), "initMs": q([r["report"].get("Init Duration") for r in lr]),
                                   "workS": q([(r.get("summary") or {}).get("timingS", {}).get("total") for r in lr]),
                                   "wallS": q([r["wallS"] for r in lr]),
                                   "maxMemMb": q([r["report"].get("Max Memory Used") for r in lr]),
                                   "costUsd": q([lambda_cost(b, mem, p) for b in billed if b])}
        cf = e["fargateCostUsd"].get("median")
        e["cheaper"] = {t: ("FaaS" if (e[f"lambda_{t}"]["costUsd"].get("median") or 1e9) < (cf or 0) else "CaaS")
                        for t in ("cold", "warm")}
        res["cases"][case] = e
    # H1 second clause: "viewshed class cheaper on CaaS"
    res["secondClauseHolds"] = all(v["cheaper"]["cold"] == "CaaS" and v["cheaper"]["warm"] == "CaaS"
                                   for v in res["cases"].values()) if res["cases"] else None
    out["H1viewshed"] = res
    md.append("\n## Table 5.y3 - H1 second clause: viewshed on CaaS (Fargate) vs FaaS (Lambda), median per job\n")
    md.append(f"Fargate {vcpu:g} vCPU / {gb:g} GB; Lambda {mem} MB. Prices {p['capturedOn']}.\n")
    md.append("| case | Fargate billed s (USD) | Lambda cold ms (USD) | Lambda warm ms (USD) | Lambda cold init ms | cheaper cold/warm |")
    md.append("|---|---|---|---|---|---|")
    for case, e in res["cases"].items():
        f = lambda d: f"{d['billedMs'].get('median')} ({(d['costUsd'].get('median') or float('nan')):.6f})"
        md.append(f"| {case} | {e['fargateBilledS'].get('median')} ({(e['fargateCostUsd'].get('median') or float('nan')):.6f}) | "
                  f"{f(e['lambda_cold'])} | {f(e['lambda_warm'])} | {e['lambda_cold']['initMs'].get('median')} | "
                  f"{e['cheaper']['cold']}/{e['cheaper']['warm']} |")
    md.append(f"\nH1 second clause (viewshed cheaper on CaaS) holds: {res['secondClauseHolds']}.\n")


# ------------------------------------------------------------------ E3c: managed batch (RQ2)
def batch_eval(out: dict, md: list[str], p: dict) -> None:
    rows = load("e3c-batch")
    if not rows:
        return
    env = next((r for r in rows if r.get("kind") == "environment"), {})
    rr = ((env.get("processes") or {}).get("vessel-density") or {}).get("resources") or {}
    vcpu, gb = float(rr.get("coresMin", 1)), float(rr.get("ramMin", 4096)) / 1024
    bj = [r for r in rows if r.get("kind") == "batch"]
    jobs = [r for r in rows if r.get("kind") == "job" and r["status"] == "successful"]
    res = {"task": {"vcpu": vcpu, "gb": gb}, "workloads": {},
           "batchFailed": sum(1 for r in bj if r["status"] != "SUCCEEDED"),
           "platformFailed": sum(1 for r in rows if r.get("kind") == "job" and r["status"] != "successful")}
    for wl in sorted({r["workload"] for r in bj}):
        ok = [r for r in bj if r["workload"] == wl and r["status"] == "SUCCEEDED"]
        billed = []
        for r in ok:
            if r.get("taskPullStartedAt") and r.get("taskStoppedAt"):
                billed.append(max(60.0, math.ceil(r["taskStoppedAt"] - r["taskPullStartedAt"])))
        pf = [r for r in jobs if r.get("workload") == wl]
        pb = [r["terms"]["fargate_billed_s"] for r in pf if r["terms"].get("fargate_billed_s")]
        res["workloads"][wl] = {
            "batch": {"n": len(ok),
                      "submitToStartS": q([r["startedAt"] - r["tClientSend"] for r in ok if r.get("startedAt")]),
                      "submitToStopS": q([r["stoppedAt"] - r["tClientSend"] for r in ok if r.get("stoppedAt")]),
                      "pullToStartS": q([r["taskStartedAt"] - r["taskPullStartedAt"] for r in ok
                                         if r.get("taskStartedAt") and r.get("taskPullStartedAt")]),
                      "workS": q([(r.get("summary") or {}).get("timingS", {}).get("total") for r in ok]),
                      "billedS": q(billed), "costUsd": q([fargate_cost(b, vcpu, gb, p) for b in billed])},
            "platform": {"n": len(pf), "T_job": q([r["terms"].get("T_job") for r in pf]),
                         "T_start": q([(r["terms"].get("T_queue") or 0) + (r["terms"].get("T_launch") or 0)
                                       + (r["terms"].get("T_prov") or 0) for r in pf]),
                         "workS": q([(r["summary"].get("timingS") or {}).get("total") for r in pf]),
                         "billedS": q(pb), "costUsd": q([fargate_cost(b, vcpu, gb, p) for b in pb])}}
    out["batch"] = res
    md.append("\n## Table 5.y4 - RQ2: vessel density as AWS Batch jobs (Fargate) vs the platform path, median per job\n")
    md.append("| workload | Batch submit->start s | Batch submit->stop s | Batch billed s (USD) | platform start s | platform T_job s | platform billed s (USD) |")
    md.append("|---|---|---|---|---|---|---|")
    for wl, e in res["workloads"].items():
        bb, pp = e["batch"], e["platform"]
        md.append(f"| {wl} | {bb['submitToStartS'].get('median')} | {bb['submitToStopS'].get('median')} | "
                  f"{bb['billedS'].get('median')} ({(bb['costUsd'].get('median') or float('nan')):.6f}) | "
                  f"{pp['T_start'].get('median')} | {pp['T_job'].get('median')} | "
                  f"{pp['billedS'].get('median')} ({(pp['costUsd'].get('median') or float('nan')):.6f}) |")
    md.append(f"\nFailures: Batch {res['batchFailed']}, platform {res['platformFailed']}.\n")



# ------------------------------------------------------------------ bootstrap confidence intervals (examiner review)
BOOT_B = 10000
RNG = np.random.default_rng(20261205)


def boot_ci(values, stat=np.median, B=BOOT_B) -> list | None:
    v = np.array([float(x) for x in values if x is not None])
    if len(v) < 3:
        return None
    s = stat(v[RNG.integers(0, len(v), (B, len(v)))], axis=1)
    lo, hi = np.percentile(s, [2.5, 97.5])
    return [float(f"{lo:.4g}"), float(f"{hi:.4g}")]


def boot_ratio_ci(num, den, B=BOOT_B) -> list | None:
    a = np.array([float(x) for x in num if x is not None]); b = np.array([float(x) for x in den if x is not None])
    if len(a) < 3 or len(b) < 3:
        return None
    s = np.median(a[RNG.integers(0, len(a), (B, len(a)))], axis=1) / np.median(b[RNG.integers(0, len(b), (B, len(b)))], axis=1)
    lo, hi = np.percentile(s, [2.5, 97.5])
    return [round(float(lo), 2), round(float(hi), 2)]


def cluster_p_ci(groups: list[list[float]], pct: float, B: int = 4000) -> list | None:
    """CI of a percentile when observations come in correlated groups (bursts): resample whole groups."""
    if len(groups) < 3:
        return None
    vals = []
    for _ in range(B):
        pick = RNG.integers(0, len(groups), len(groups))
        vals.append(np.percentile(np.concatenate([groups[i] for i in pick]), pct))
    lo, hi = np.percentile(vals, [2.5, 97.5])
    return [round(float(lo), 1), round(float(hi), 1)]


def cis(out: dict, md: list[str], p: dict) -> None:
    res = {"method": f"percentile bootstrap, B={BOOT_B}, 95 %, seed 20261205; bursts resampled as whole groups"}
    # E1 (Table 5.4, F2)
    e1rows = [r for r in load("e1-latency") if r.get("kind") == "job" and r["status"] == "successful"]
    e1 = {}
    for case in sorted({r["case"] for r in e1rows}):
        rs = [r for r in e1rows if r["case"] == case]
        g = lambda k: [r["terms"].get(k) for r in rs]
        e1[case] = {"T_job": boot_ci(g("T_job")), "T_prov": boot_ci(g("T_prov")), "T_prov_pull": boot_ci(g("T_prov_pull")),
                    "provShare": boot_ci([a / b for a, b in zip(g("T_prov"), g("T_job")) if a and b])}
    res["E1"] = e1
    # H1 crossover (F1): resample the measured overhead samples, recompute t*, express as deviation from prediction
    h = out.get("H1") or {}
    smp = h.get("_samples")
    if smp:
        pred = h["crossover"]["predictedS"]
        oc = np.array(smp["overheadsCaas"]); cold = np.array([o for o, t in smp["overheadsFaas"] if t == "cold"])
        warm = np.array([o for o, t in smp["overheadsFaas"] if t == "warm"])
        devs = {"cold": [], "warm": []}
        for _ in range(2000):
            mc = float(np.median(oc[RNG.integers(0, len(oc), len(oc))]))
            for k, arr in (("cold", cold), ("warm", warm)):
                ml = float(np.median(arr[RNG.integers(0, len(arr), len(arr))]))
                devs[k].append(100 * (crossover(p, smp["vcpu"], smp["gb"], smp["memMb"], mc, ml) - pred) / pred)
        res["H1"] = {k: [round(float(x), 1) for x in np.percentile(v, [2.5, 97.5])] for k, v in devs.items()}
        res["H1"]["caasOverheadS"] = boot_ci(oc)
    # H2 (Table 5.6): ratios full/range of medians
    h2rows = [r for r in load("e4-h2") if r.get("kind") == "job" and r["status"] == "successful"]
    h2 = {}
    for side in sorted({r["sideKm"] for r in h2rows if r["mode"] == "full"}):
        rng_ = [r for r in h2rows if r["mode"] == "range" and r["sideKm"] == side]
        full = [r for r in h2rows if r["mode"] == "full" and r["sideKm"] == side]
        h2[f"{side}km"] = {"bytesRatio": boot_ratio_ci([r["summary"].get("bytesReceived") for r in full],
                                                       [r["summary"].get("bytesReceived") for r in rng_]),
                           "tDataRatio": boot_ratio_ci([r["terms"].get("T_data") for r in full],
                                                       [r["terms"].get("T_data") for r in rng_])}
    res["H2"] = h2
    # H3 (F4): queue-wait median and p95 at level 50, bursts as groups
    jobs = [r for r in load("e2-concurrency") if r.get("kind") == "job" and r.get("level") == 50]
    groups = [[r["terms"]["T_queue"] for r in jobs if r["rep"] == rep and r["terms"].get("T_queue") is not None]
              for rep in sorted({r["rep"] for r in jobs})]
    res["H3"] = {"level50_p95": cluster_p_ci(groups, 95), "level50_median": cluster_p_ci(groups, 50)}
    out["CI"] = res
    md.append("\n## Bootstrap 95 % confidence intervals (examiner review)\n")
    md.append(f"Method: {res['method']}.\n")
    for case, v in e1.items():
        md.append(f"- E1 {case}: T_job {v['T_job']}, T_prov {v['T_prov']}, pull {v['T_prov_pull']}, prov share {v['provShare']}")
    if "H1" in res:
        md.append(f"- H1 crossover deviation from prediction (%): cold {res['H1']['cold']}, warm {res['H1']['warm']}; "
                  f"CaaS overhead median {res['H1']['caasOverheadS']} s")
    for side, v in h2.items():
        md.append(f"- H2 {side}: bytes ratio {v['bytesRatio']}, T_data ratio {v['tDataRatio']}")
    md.append(f"- H3 level 50: queue-wait p95 {res['H3']['level50_p95']} s, median {res['H3']['level50_median']} s")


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
IDLE_SNAPSHOT_20261205 = {"ecrGb": 1.38, "ecrUsd": 0.138, "dataGb": 0.125, "s3Usd": 0.0029, "totalUsdPerMonth": 0.141,
                          "measuredOn": "2026-12-05",
                          "note": "Lambda, API Gateway, SQS, DynamoDB on-demand, Fargate: no charge when idle. Excluded: "
                                  "CloudWatch Logs, Cognito, CloudFront, data transfer (sized in billing-2026-12-07.json)."}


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
            "note": "Lambda, API Gateway, SQS, DynamoDB on-demand, Fargate: no charge when idle. Excluded: CloudWatch "
                    "Logs, Cognito, CloudFront, data transfer (sized in billing-2026-12-07.json)."}
    idle["totalUsdPerMonth"] = round(idle["ecrUsd"] + idle["s3Usd"], 3)
    idle["measuredOn"] = datetime.date.today().isoformat()
    # The idle cost is a live measurement of the account. The thesis reports the state of the measurement run
    # (2026-12-05); later review runs left superseded image versions and validation data behind. Both are kept.
    out["costs"] = {"prices": p, "perJob": per, "idleMonthly": IDLE_SNAPSHOT_20261205, "idleMonthlyRemeasured": idle}

    md.append("\n## Table 5.v - Cost per analysis (median) and idle platform cost\n")
    md.append(f"Prices: AWS Price List, eu-north-1, captured {p['capturedOn']}. Fargate includes public IPv4 per task-hour.\n")
    md.append("| case | task | billed s | USD per job |")
    md.append("|---|---|---|---|")
    for case, v in per.items():
        task = f"{v['vcpu']:g} vCPU / {v['gb']:g} GB" if "vcpu" in v else "Lambda"
        md.append(f"| {case} | {task} | {v.get('billedS', {}).get('median', '-')} | {v['totalUsdMedian']:.6f} |")
    snap = IDLE_SNAPSHOT_20261205
    md.append(f"\nIdle (measurement run, 2026-12-05): ECR {snap['ecrGb']} GB (${snap['ecrUsd']}/mo) + data {snap['dataGb']} GB "
              f"(${snap['s3Usd']}/mo) = **${snap['totalUsdPerMonth']}/month**.\n")
    md.append(f"Idle re-measured {idle['measuredOn']} (after the review runs; superseded image versions and validation "
              f"data retained): ECR {idle['ecrGb']} GB (${idle['ecrUsd']}/mo) + data {idle['dataGb']} GB "
              f"(${idle['s3Usd']}/mo) = ${idle['totalUsdPerMonth']}/month.\n")


def main() -> None:
    p = prices()
    out, md = {}, ["# Phase 6 results (generated by eval/analyze.py - do not edit)\n"]
    for fn in (lambda: e1(out, md), lambda: h1(out, md, p), lambda: h1_sensitivity(out, md, p),
               lambda: h1_viewshed(out, md, p), lambda: batch_eval(out, md, p), lambda: h2(out, md),
               lambda: h3(out, md), lambda: costs(out, md, p), lambda: cis(out, md, p)):
        try:
            fn()
        except Exception as e:  # partial data during runs: report and continue
            md.append(f"\n> analysis step failed: {type(e).__name__}: {e}\n")
    for name in ("validation-viewshed.json", "validation-vessel.json", "validation-ndvi.json"):
        f = RES / name
        if f.exists():
            out[name.removesuffix(".json")] = json.loads(f.read_text())
    if "H1" in out:
        out["H1"].pop("_samples", None)
    (RES / "analysis.json").write_text(json.dumps(out, indent=2, default=str))
    (RES / "tables.md").write_text("\n".join(md), encoding="utf-8")
    print("\n".join(md))


if __name__ == "__main__":
    main()
