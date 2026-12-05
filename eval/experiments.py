"""Phase 6 experiments (thesis 5.6). Every run appends raw JSONL records under eval/results/raw/.

  uv run experiments.py seed-faas            register the operator-managed FaaS variant (RQ2)
  uv run experiments.py slots [--reset]      inspect / reset the admission-control counter
  uv run experiments.py latency --reps 10    E1: scenario 1 (sequential) Eq. 3.1 decomposition, all processes
  uv run experiments.py concurrency --reps 10 --levels 10 50   E2/H3: concurrent submissions (viewshed)
  uv run experiments.py h1 --reps 10         E3/H1: vessel-density Fargate vs Lambda
  uv run experiments.py h2 --reps 10         E4/H2: ndvi-anomaly range reads vs full download over AOI sizes
  uv run experiments.py local --reps 10      E5: local-execution baseline (viewshed image, local Docker)
"""
from __future__ import annotations

import argparse
import json
import math
import random
import re
import subprocess
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from pathlib import Path

from common import EVAL_DIR, Api, RawLog, Stack, decompose, environment_record, session, utcnow, wait_all

REPO = EVAL_DIR.parent
PROCESSES = ["viewshed", "vessel-density", "ndvi-anomaly", "vessel-density-faas"]

VIEWSHED_SMALL = {"radius": 10000}
VIEWSHED_LARGE = {"radius": 25000}
VESSEL_WORKLOADS = {  # RQ2 workload classes: same 87 MB input, increasing compute/output
    "W1-1h-2km": {"start": "2026-11-13T00:00:00", "end": "2026-11-13T01:00:00", "cellSize": 2000},
    "W2-24h-2km": {"start": "2026-11-13T00:00:00", "end": "2026-11-14T00:00:00", "cellSize": 2000},
    "W3-24h-500m": {"start": "2026-11-13T00:00:00", "end": "2026-11-14T00:00:00", "cellSize": 500},
}
NDVI_CENTER = (32.75, 37.57)
NDVI_SIDES_KM = [5, 10, 20, 40]


def bbox_km(side_km: float, center=NDVI_CENTER) -> str:
    lon, lat = center
    dlat = side_km / 2 / 111.32
    dlon = side_km / 2 / (111.32 * math.cos(math.radians(lat)))
    return f"{lon - dlon:.5f},{lat - dlat:.5f},{lon + dlon:.5f},{lat + dlat:.5f}"


# ---------------------------------------------------------------- helpers
def submit(api: Api, process: str, inputs: dict) -> dict:
    status, t0, t1 = api.execute(process, inputs)
    return {"jobId": status["jobID"], "process": process, "inputs": inputs, "tClientSend": t0, "tClientRecv": t1}


def collect(api: Api, log: RawLog, subs: list[dict], extra: dict | None = None, timeout_s: int = 2400) -> list[dict]:
    jobs = wait_all(api, [s["jobId"] for s in subs], timeout_s=timeout_s)
    # Billing timestamps arrive with the later STOPPED event; wait for them (bounded).
    deadline = time.time() + 180
    for jid, job in jobs.items():
        while (job.get("timestamps") or {}).get("tTaskStopped") is None and time.time() < deadline \
                and (job.get("timestamps") or {}).get("tTaskStart"):
            time.sleep(5)
            job = jobs[jid] = api.job(jid)
    out = []
    for s in subs:
        job = jobs[s["jobId"]]
        summary = api.summary(s["jobId"]) if job["status"] == "successful" else None
        rec = {"kind": "job", **s, **(extra or {}), "status": job["status"], "failureCode": job.get("failureCode"),
               "timestamps": job.get("timestamps"), "taskSize": job.get("taskSize"),
               "terms": decompose(job, summary, s["tClientSend"]),
               "summary": {k: v for k, v in (summary or {}).items() if k not in ("previewBounds",)}}
        log.write(rec)
        out.append(rec)
    return out


def brief(recs: list[dict]) -> str:
    ok = sum(r["status"] == "successful" for r in recs)
    tj = sorted(r["terms"]["T_job"] for r in recs if r["terms"]["T_job"] is not None)
    med = tj[len(tj) // 2] if tj else None
    return f"{ok}/{len(recs)} ok, median T_job={med}"


def wait_idle(api: Api) -> None:
    """Interleaving discipline: start each measurement from an idle execution plane."""
    table = session.resource("dynamodb").Table(api.stack["JobsTableName"])
    for _ in range(120):
        item = table.get_item(Key={"jobId": "#slots"}).get("Item") or {}
        if int(item.get("running", 0)) == 0:
            return
        time.sleep(5)
    raise RuntimeError("execution plane did not become idle")


# ---------------------------------------------------------------- commands
def cmd_seed_faas(api: Api, _a) -> None:
    cwl = (REPO / "workers" / "vessel-density" / "package.cwl.json").read_text(encoding="utf-8")
    cwl = json.loads(cwl.replace("{{DATA_BUCKET}}", api.stack["DataBucketName"]).replace("{{REPO_URI}}", "n/a"))
    cwl["id"] = "vessel-density-faas"
    cwl["label"] += " [functions substrate]"
    cwl["hints"] = {"geoproc:substrate": "lambda", "ResourceRequirement": {"ramMin": 3008}}
    table = session.resource("dynamodb").Table(api.stack["ProcessesTableName"])
    table.put_item(Item={
        "processId": "vessel-density-faas", "version": "1.0.0", "substrate": "lambda",
        "lambdaFunction": api.stack["VesselFaasFunctionName"], "owner": "operator", "status": "active",
        "createdAt": utcnow(), "descriptor": json.loads(json.dumps(cwl), parse_float=Decimal),
    })
    print("seeded vessel-density-faas ->", api.stack["VesselFaasFunctionName"])


def cmd_slots(api: Api, a) -> None:
    table = session.resource("dynamodb").Table(api.stack["JobsTableName"])
    item = table.get_item(Key={"jobId": "#slots"}).get("Item")
    print("slots:", item)
    if a.reset:
        running = [j for j in api.jobs() if j["status"] == "running"]
        if running:
            raise SystemExit(f"{len(running)} jobs running; not resetting")
        table.put_item(Item={"jobId": "#slots", "running": 0})
        print("reset to 0")


def cmd_latency(api: Api, a) -> None:
    log = RawLog("e1-latency")
    log.write(environment_record(api, PROCESSES))
    cases = [("viewshed", "viewshed-10km", VIEWSHED_SMALL), ("viewshed", "viewshed-25km", VIEWSHED_LARGE),
             ("vessel-density", "vessel-24h-2km", VESSEL_WORKLOADS["W2-24h-2km"]),
             ("ndvi-anomaly", "ndvi-default", {})]
    for rep in range(a.reps):
        order = cases[:]
        random.shuffle(order)  # interleaved, randomized order (5.6.1)
        for process, case, inputs in order:
            wait_idle(api)
            recs = collect(api, log, [submit(api, process, inputs)], {"case": case, "rep": rep})
            print(f"rep {rep} {case}: {brief(recs)}", flush=True)


def cmd_concurrency(api: Api, a) -> None:
    log = RawLog("e2-concurrency")
    log.write(environment_record(api, ["viewshed"]))
    for rep in range(a.reps):
        for level in a.levels:
            wait_idle(api)
            spacing = 60.0 / level if level >= 50 else 1.0  # QA2: 50 submissions spread over 1 min
            subs, t_start = [], time.time()
            for i in range(level):
                due = t_start + i * spacing
                time.sleep(max(0.0, due - time.time()))
                subs.append(submit(api, "viewshed", VIEWSHED_SMALL))
            recs = collect(api, log, subs, {"case": f"burst-{level}", "rep": rep, "level": level})
            t_sub = [r["tClientSend"] for r in recs]
            ends = [r["terms"]["T_job"] + r["tClientSend"] for r in recs if r["terms"]["T_job"] is not None]
            log.write({"kind": "burst", "level": level, "rep": rep, "submitSpanS": max(t_sub) - min(t_sub),
                       "makespanS": (max(ends) - min(t_sub)) if ends else None,
                       "failed": sum(r["status"] != "successful" for r in recs)})
            print(f"rep {rep} level {level}: {brief(recs)}", flush=True)


REPORT_RE = re.compile(r"(Init Duration|Billed Duration|Duration|Max Memory Used|Memory Size): ([\d.]+)")


def invoke_faas(api: Api, inputs: dict) -> dict:
    import base64
    lam = session.client("lambda")
    payload = {"jobId": str(uuid.uuid4()), "processId": "vessel-density-faas", "inputs": inputs}
    t0 = time.time()
    r = lam.invoke(FunctionName=api.stack["VesselFaasFunctionName"], Payload=json.dumps(payload).encode(),
                   LogType="Tail")
    wall = time.time() - t0
    tail = base64.b64decode(r.get("LogResult", "")).decode(errors="replace")
    report = {k: float(v) for k, v in REPORT_RE.findall(tail[tail.rfind("REPORT"):])}
    body = json.loads(r["Payload"].read() or b"{}")
    return {"jobId": payload["jobId"], "wallS": round(wall, 3), "functionError": r.get("FunctionError"),
            "report": report, "summary": body.get("summary") if isinstance(body, dict) else None,
            "error": None if not r.get("FunctionError") else body}


def force_cold(api: Api) -> None:
    lam = session.client("lambda")
    fn = api.stack["VesselFaasFunctionName"]
    cfg = lam.get_function_configuration(FunctionName=fn)
    env = cfg.get("Environment", {}).get("Variables", {})
    env["COLD_TAG"] = uuid.uuid4().hex[:8]  # any config change retires warm environments
    lam.update_function_configuration(FunctionName=fn, Environment={"Variables": env})
    lam.get_waiter("function_updated_v2").wait(FunctionName=fn)


def cmd_h1(api: Api, a) -> None:
    log = RawLog("e3-h1")
    log.write(environment_record(api, ["vessel-density", "vessel-density-faas"]))
    data_bucket = api.stack["DataBucketName"]
    ais = f"s3://{data_bucket}/ais/dma/aisdk-2026-11-13.parquet"
    for rep in range(a.reps):
        wl = list(VESSEL_WORKLOADS.items())
        random.shuffle(wl)
        wait_idle(api)
        subs = []
        for name, inputs in wl:  # Fargate jobs run concurrently while the FaaS invocations execute
            subs.append(submit(api, "vessel-density", {**inputs, "shipType": "all"}) | {"workload": name})
        for name, inputs in wl:
            full = {**inputs, "shipType": "all", "ais": ais}
            force_cold(api)
            for temp in ("cold", "warm"):
                res = invoke_faas(api, full)
                log.write({"kind": "faas", "workload": name, "rep": rep, "start": temp, **res})
                print(f"rep {rep} {name} lambda-{temp}: {res['report'].get('Billed Duration')} ms billed "
                      f"err={res['functionError']}", flush=True)
        recs = []
        for s in subs:
            recs += collect(api, log, [s], {"case": s["workload"], "rep": rep, "workload": s["workload"]})
        print(f"rep {rep} fargate: {brief(recs)}", flush=True)
    # End-to-end through the OGC sync path (eligibility-gated FaaS class), a few reps only.
    for rep in range(min(3, a.reps)):
        t0 = time.time()
        status, _, _ = api.execute("vessel-density-faas", VESSEL_WORKLOADS["W2-24h-2km"])
        log.write({"kind": "faas-api", "rep": rep, "wallS": round(time.time() - t0, 3), "outputs": status})
        print(f"api sync rep {rep}: {time.time() - t0:.1f}s", flush=True)


def cmd_h2(api: Api, a) -> None:
    log = RawLog("e4-h2")
    log.write(environment_record(api, ["ndvi-anomaly"]))
    cases = [("range", s) for s in NDVI_SIDES_KM] + [("full", s) for s in a.full_sides]
    for rep in range(a.reps):
        order = cases[:]
        random.shuffle(order)
        wait_idle(api)
        subs = [submit(api, "ndvi-anomaly", {"bbox": bbox_km(side), "accessMode": mode})
                | {"case": f"{mode}-{side}km", "mode": mode, "sideKm": side} for mode, side in order]
        recs = collect(api, log, subs, {"rep": rep})
        print(f"rep {rep}: {brief(recs)}", flush=True)


def cmd_local(api: Api, a) -> None:
    log = RawLog("e5-local")
    dem = REPO / ".cache" / "dem"
    image = f"{api.stack['WorkerRepoUri']}:viewshed"
    inputs = {"observerLon": 26.3236, "observerLat": 40.2342, "observerHeight": 2.0, **VIEWSHED_SMALL,
              "dem": "/data/Copernicus_DSM_COG_10_N40_00_E026_00_DEM.tif"}
    log.write({"kind": "environment", "image": image, "host": "local Docker Desktop (WSL2)", "at": utcnow()})
    for rep in range(a.reps):
        with tempfile.TemporaryDirectory() as out:
            t0 = time.time()
            p = subprocess.run(["docker", "run", "--rm", "-v", f"{dem}:/data:ro", "-v", f"{out}:/out",
                                "-e", f"INPUT_JSON={json.dumps(inputs)}", "-e", "OUTPUT_PREFIX=/out", image],
                               capture_output=True, text=True)
            wall = time.time() - t0
            summary = json.loads((Path(out) / "summary.json").read_text()) if p.returncode == 0 else None
        log.write({"kind": "local", "rep": rep, "wallS": round(wall, 3), "exit": p.returncode,
                   "summary": summary, "stderr": p.stderr[-500:] if p.returncode else None})
        print(f"rep {rep}: {wall:.1f}s exit={p.returncode}", flush=True)


def cmd_smoke(api: Api, _a) -> None:
    log = RawLog("smoke")
    subs = [submit(api, "viewshed", VIEWSHED_SMALL),
            submit(api, "ndvi-anomaly", {"bbox": bbox_km(5), "accessMode": "full"}) | {"case": "full-5km"}]
    res = invoke_faas(api, {**VESSEL_WORKLOADS["W1-1h-2km"], "shipType": "all",
                            "ais": f"s3://{api.stack['DataBucketName']}/ais/dma/aisdk-2026-11-13.parquet"})
    print("faas:", json.dumps({k: res[k] for k in ("wallS", "functionError", "report")}),
          (res["summary"] or {}).get("cells"), res["error"])
    for r in collect(api, log, subs):
        print(r["process"], r["status"], r["failureCode"], json.dumps(r["terms"]))
        print("   summary:", {k: r["summary"].get(k) for k in ("bytesReceived", "aoiFraction", "accessMode",
                                                                "timingS", "visibleAreaKm2")})


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("seed-faas")
    s = sub.add_parser("slots")
    s.add_argument("--reset", action="store_true")
    for name in ("latency", "h1", "local"):
        sub.add_parser(name).add_argument("--reps", type=int, default=10)
    c = sub.add_parser("concurrency")
    c.add_argument("--reps", type=int, default=10)
    c.add_argument("--levels", type=int, nargs="+", default=[10, 50])
    h = sub.add_parser("h2")
    h.add_argument("--reps", type=int, default=10)
    h.add_argument("--full-sides", type=int, nargs="+", default=[5, 40])
    sub.add_parser("smoke")
    a = ap.parse_args()
    api = Api(Stack())
    {"seed-faas": cmd_seed_faas, "slots": cmd_slots, "latency": cmd_latency, "concurrency": cmd_concurrency,
     "h1": cmd_h1, "h2": cmd_h2, "local": cmd_local, "smoke": cmd_smoke}[a.cmd](api, a)


if __name__ == "__main__":
    main()
