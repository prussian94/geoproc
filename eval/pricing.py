"""Snapshot of the unit prices used by Eq. 3.2 and the cost tables (thesis 5.6.4), from the public AWS
Price List bulk files (no credentials). Writes eval/results/pricing-<date>.json with source URLs."""
from __future__ import annotations

import json
import re
from datetime import date

import requests

import common  # noqa: F401  (sanitizes CA-bundle env)
from common import RAW_DIR

REGION = "eu-north-1"
BASE = "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/{svc}/current/{region}/index.json"
WANTED = {  # service -> {name: usagetype regex}
    "AmazonECS": {"fargate_vcpu_hour": r"^EUN1-Fargate-vCPU-Hours:perCPU$",
                  "fargate_gb_hour": r"^EUN1-Fargate-GB-Hours$"},
    "AWSLambda": {"lambda_gb_second_x86": r"^EUN1-Lambda-GB-Second$",
                  "lambda_request": r"^EUN1-Request$"},
    "AmazonVPC": {"public_ipv4_hour": r"^EUN1-PublicIPv4:InUseAddress$"},
    "AmazonS3": {"s3_standard_gb_month": r"^EUN1-TimedStorage-ByteHrs$",
                 "s3_get_per_request": r"^EUN1-Requests-Tier2$", "s3_put_per_request": r"^EUN1-Requests-Tier1$"},
    "AmazonDynamoDB": {"ddb_write_request_unit": r"^EUN1-WriteRequestUnits$",
                       "ddb_read_request_unit": r"^EUN1-ReadRequestUnits$"},
    "AWSQueueService": {"sqs_request": r"^EUN1-Requests-(RBP|Tier1)$"},
    "AmazonApiGateway": {"http_api_request": r"^EUN1-ApiGatewayHttpRequest$"},
    "AmazonECR": {"ecr_storage_gb_month": r"^EUN1-TimedStorage-ByteHrs$"},
    "AmazonCloudWatch": {"cw_logs_ingest_gb": r"^EUN1-DataProcessing-Bytes$"},
}


def extract(svc: str, wanted: dict[str, str]) -> dict:
    url = BASE.format(svc=svc, region=REGION)
    offer = requests.get(url, timeout=300).json()
    out = {}
    for name, pattern in wanted.items():
        rx = re.compile(pattern)
        skus = [s for s, p in offer["products"].items() if rx.match(p.get("attributes", {}).get("usagetype", ""))]
        tiers = []
        for sku in skus:
            for term in offer["terms"].get("OnDemand", {}).get(sku, {}).values():
                for dim in term["priceDimensions"].values():
                    tiers.append({"usd": float(dim["pricePerUnit"].get("USD", "nan")), "unit": dim["unit"],
                                  "beginRange": dim.get("beginRange"), "endRange": dim.get("endRange"),
                                  "description": dim["description"]})
        tiers.sort(key=lambda t: float(t["beginRange"] or 0))
        out[name] = {"usagetypeRegex": pattern, "tiers": tiers}
    return {"source": url, "publicationDate": offer.get("publicationDate"), "prices": out}


def main() -> None:
    snap = {"capturedOn": date.today().isoformat(), "region": REGION, "services": {}}
    for svc, wanted in WANTED.items():
        try:
            snap["services"][svc] = extract(svc, wanted)
        except Exception as e:  # keep partial snapshots; report what failed
            snap["services"][svc] = {"error": str(e)}
        for name, v in snap["services"][svc].get("prices", {}).items():
            first = v["tiers"][0] if v["tiers"] else {}
            print(f"{name:28} {first.get('usd')} USD / {first.get('unit')}  ({len(v['tiers'])} tiers)")
    out = RAW_DIR.parent / f"pricing-{snap['capturedOn']}.json"
    out.write_text(json.dumps(snap, indent=2))
    print("->", out)


if __name__ == "__main__":
    main()
