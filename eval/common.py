"""Shared harness plumbing: stack outputs, auth, OGC API client, raw-record persistence (thesis 5.6.1)."""
from __future__ import annotations

import base64
import json
import os
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import boto3
import requests

# A stale CA-bundle variable (left by a PostgreSQL installer on the measurement host) breaks TLS.
for _var in ("REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"):
    if os.environ.get(_var) and not Path(os.environ[_var]).exists():
        del os.environ[_var]
# Same installer sets PROJ/GDAL data paths that shadow the data bundled with the rasterio wheel.
for _var in ("PROJ_LIB", "PROJ_DATA", "GDAL_DATA", "GDAL_DRIVER_PATH"):
    os.environ.pop(_var, None)

REGION = "eu-north-1"
PROFILE = "geoproc-cloud"
STACK = "GeoprocPlatform"
EVAL_DIR = Path(__file__).resolve().parent
RAW_DIR = EVAL_DIR / "results" / "raw"
TERMINAL = {"successful", "failed", "dismissed"}

session = boto3.Session(profile_name=PROFILE, region_name=REGION)


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def ts(value: str | None) -> float | None:
    if not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


class Stack:
    def __init__(self) -> None:
        cfn = session.client("cloudformation")
        outs = cfn.describe_stacks(StackName=STACK)["Stacks"][0]["Outputs"]
        self.o = {x["OutputKey"]: x["OutputValue"] for x in outs}

    def __getitem__(self, key: str) -> str:
        return self.o[key]


class Api:
    """OGC API - Processes client authenticated as the deployer client (client-credentials grant)."""

    def __init__(self, stack: Stack) -> None:
        self.stack = stack
        self.url = stack["ApiUrl"].rstrip("/")
        self.http = requests.Session()
        self._token_exp = 0.0

    def _auth(self) -> dict[str, str]:
        if time.time() > self._token_exp - 120:
            idp = session.client("cognito-idp")
            secret = idp.describe_user_pool_client(
                UserPoolId=self.stack["UserPoolId"], ClientId=self.stack["DeployerClientId"]
            )["UserPoolClient"]["ClientSecret"]
            basic = base64.b64encode(f"{self.stack['DeployerClientId']}:{secret}".encode()).decode()
            r = requests.post(self.stack["TokenUrl"], headers={"Authorization": f"Basic {basic}"},
                              data={"grant_type": "client_credentials", "scope": "geoproc/deploy"}, timeout=30)
            r.raise_for_status()
            tok = r.json()
            self.http.headers["Authorization"] = f"Bearer {tok['access_token']}"
            self._token_exp = time.time() + tok["expires_in"]
        return {}

    def _req(self, method: str, path: str, **kw) -> requests.Response:
        self._auth()
        for attempt in range(8):  # account Lambda concurrency is 10: tolerate throttling
            r = self.http.request(method, f"{self.url}{path}", timeout=60, **kw)
            if r.status_code not in (429, 500, 502, 503) or (r.status_code == 500 and method == "POST"):
                return r
            time.sleep(1.5 * (attempt + 1))
        return r

    def execute(self, process: str, inputs: dict) -> tuple[dict, float, float]:
        """Returns (response json, client send time, client receive time)."""
        t0 = time.time()
        # response=document: sync (FaaS) processes return a results document; since 2026-12-06 the default
        # (raw) returns bare values (OGC Req 28/29). Async processes are unaffected.
        r = self._req("POST", f"/processes/{process}/execution", json={"inputs": inputs, "response": "document"})
        t1 = time.time()
        if r.status_code >= 400:
            raise RuntimeError(f"execute {process}: {r.status_code} {r.text[:300]}")
        return r.json(), t0, t1

    def job(self, job_id: str) -> dict:
        r = self._req("GET", f"/jobs/{job_id}")
        r.raise_for_status()
        return r.json()

    def jobs(self) -> list[dict]:
        r = self._req("GET", "/jobs")
        r.raise_for_status()
        return r.json()["jobs"]

    def results(self, job_id: str) -> dict:
        r = self._req("GET", f"/jobs/{job_id}/results")
        r.raise_for_status()
        return r.json()

    def summary(self, job_id: str) -> dict | None:
        try:
            href = self.results(job_id).get("summary", {}).get("href")
            return requests.get(href, timeout=60).json() if href else None
        except requests.RequestException:
            return None

    def process(self, process_id: str) -> dict:
        r = self._req("GET", f"/processes/{process_id}")
        r.raise_for_status()
        return r.json()


def wait_all(api: Api, job_ids: list[str], timeout_s: int = 1800, poll_s: float = 10) -> dict[str, dict]:
    """Poll the (single) job list until all given jobs are terminal; avoids N polling requests."""
    pending, done = set(job_ids), {}
    deadline = time.time() + timeout_s
    while pending and time.time() < deadline:
        time.sleep(poll_s)
        for j in api.jobs():
            if j["jobID"] in pending and j["status"] in TERMINAL:
                done[j["jobID"]] = j
                pending.discard(j["jobID"])
    for jid in pending:
        done[jid] = api.job(jid)
    return done


def decompose(job: dict, summary: dict | None, t_client_send: float | None = None) -> dict:
    """Eq. 3.1 terms (seconds) from the QA6 timestamps + worker-reported timings."""
    t = {k: ts(v) for k, v in (job.get("timestamps") or {}).items()}

    def d(a: str, b: str) -> float | None:
        return round(t[b] - t[a], 3) if t.get(a) and t.get(b) else None

    out = {
        "T_queue": d("tSubmit", "tDequeue"),
        "T_launch": d("tDequeue", "tTaskStart"),
        "T_prov": d("tTaskStart", "tProcStart"),
        "T_prov_prepull": d("tTaskCreated", "tPullStart"),
        "T_prov_pull": d("tPullStart", "tPullEnd"),
        "T_prov_postpull": d("tPullEnd", "tProcStart"),
        "T_container": d("tProcStart", "tProcEnd"),
        "T_persist": d("tProcEnd", "tPersist"),
        "T_job": d("tSubmit", "tPersist"),
        "fargate_billed_s": None,
    }
    if t.get("tPullStart") and t.get("tTaskStopped"):
        import math
        out["fargate_billed_s"] = max(60, math.ceil(t["tTaskStopped"] - t["tPullStart"]))
    if t_client_send and t.get("tSubmit"):
        out["T_api_client_to_submit"] = round(t["tSubmit"] - t_client_send, 3)
    timing = (summary or {}).get("timingS", {})
    out["T_data"] = timing.get("dataRead")
    out["T_comp"] = timing.get("compute", timing.get("readAndCompute"))
    out["T_worker_total"] = timing.get("total")
    return out


class RawLog:
    """Append-only JSONL of every measured run; the raw data behind every Ch. 5 number."""

    def __init__(self, experiment: str) -> None:
        RAW_DIR.mkdir(parents=True, exist_ok=True)
        self.run_id = f"{experiment}-{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}-{uuid.uuid4().hex[:6]}"
        self.path = RAW_DIR / f"{self.run_id}.jsonl"

    def write(self, record: dict) -> None:
        record = {"runId": self.run_id, "loggedAt": utcnow(), **record}
        with self.path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, default=str) + "\n")


def environment_record(api: Api, processes: list[str]) -> dict:
    """Region, task sizes, image digests and harness time: recorded with every experiment (5.6.1).

    Read from the registry table directly (operator access): digests are not part of the OGC description.
    """
    table = session.resource("dynamodb").Table(api.stack["ProcessesTableName"])
    procs = {}
    for p in processes:
        item = table.get_item(Key={"processId": p}).get("Item") or {}
        hints = (item.get("descriptor") or {}).get("hints") or {}
        procs[p] = {k: item.get(k) for k in ("version", "imageDigest", "substrate", "lambdaFunction", "taskDefArn")}
        procs[p]["resources"] = hints.get("ResourceRequirement")
    return {"kind": "environment", "region": REGION, "apiUrl": api.url, "processes": procs, "at": utcnow()}
