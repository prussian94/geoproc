"""Functions-substrate entry point for the viewshed package (RQ2/H1 controlled comparison).

Same viewshed.py and GDAL build as the container variant; only the entry point differs (as for vessel-density).
Event: {"jobId": "<uuid>", "inputs": {...}}; outputs go to s3://$RESULTS_BUCKET/jobs/<jobId>/.
"""
import json
import os
import re

import viewshed


def handler(event, _context):
    job_id = str(event.get("jobId", ""))
    if not re.fullmatch(r"[0-9a-f-]{36}", job_id):
        raise ValueError("jobId must be a UUID")
    os.environ["INPUT_JSON"] = json.dumps(event.get("inputs") or {})
    os.environ["OUTPUT_PREFIX"] = f"s3://{os.environ['RESULTS_BUCKET']}/jobs/{job_id}"
    try:
        summary = viewshed.main()
    except viewshed.InputError as e:
        viewshed.report_error(str(e))
        raise
    finally:
        for f in ("/tmp/dem_utm.tif", "/tmp/viewshed.tif", "/tmp/vs3857.tif", "/tmp/rgba.tif"):
            try:
                os.remove(f)
            except OSError:
                pass
    return {"summary": {k: v for k, v in summary.items() if k != "previewBounds"}}
