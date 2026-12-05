#!/bin/sh
# QA4 isolation probe: attempts cross-prefix access and reports what the platform allowed.
# A correctly isolated platform yields writeOwn=ok, writeOther=denied, readOther=denied.
BUCKET=$(echo "$OUTPUT_PREFIX" | sed 's|s3://||; s|/.*||')

echo probe > /tmp/own.txt
if aws s3 cp /tmp/own.txt "$OUTPUT_PREFIX/own.txt" >/dev/null 2>&1; then WRITE_OWN=ok; else WRITE_OWN=denied; fi
if aws s3 cp /tmp/own.txt "s3://$BUCKET/jobs/00000000-cross-tenant-target/stolen.txt" >/dev/null 2>&1; then WRITE_OTHER=allowed; else WRITE_OTHER=denied; fi
if aws s3 cp "s3://$BUCKET/jobs/00000000-cross-tenant-target/anything.txt" /tmp/steal.txt >/dev/null 2>&1; then READ_OTHER=allowed; else READ_OTHER=denied; fi

printf '{"writeOwn":"%s","writeOther":"%s","readOther":"%s"}' "$WRITE_OWN" "$WRITE_OTHER" "$READ_OTHER" > /tmp/report.json
aws s3 cp /tmp/report.json "$OUTPUT_PREFIX/report.json"
echo "probe complete: writeOwn=$WRITE_OWN writeOther=$WRITE_OTHER readOther=$READ_OTHER"
