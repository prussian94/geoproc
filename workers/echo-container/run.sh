#!/bin/sh
# Container-class echo worker: honors the platform I/O contract (JOB_ID, INPUT_JSON, OUTPUT_PREFIX).
set -e
sleep "${SLEEP_SECONDS:-0}"
printf '{"jobId":"%s","echoed":%s}' "$JOB_ID" "${INPUT_JSON:-null}" > /tmp/result.json
aws s3 cp /tmp/result.json "$OUTPUT_PREFIX/result.json"
echo "done: $OUTPUT_PREFIX/result.json"
