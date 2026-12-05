# Stage case-study data (thesis 5.1): download + convert locally, upload to the platform data bucket.
. "$PSScriptRoot\_env.ps1"
$bucket = $Stack['DataBucketName']
$root = Split-Path $PSScriptRoot -Parent

uv run "$PSScriptRoot\stage_data.py" $bucket
if ($LASTEXITCODE -ne 0) { throw 'staging script failed' }

aws s3 cp "$root\.cache\dem\Copernicus_DSM_COG_10_N40_00_E026_00_DEM.tif" "s3://$bucket/dem/copernicus-glo30/Copernicus_DSM_COG_10_N40_00_E026_00_DEM.tif" --only-show-errors
aws s3 cp "$root\.cache\ais\aisdk-2026-11-13.parquet" "s3://$bucket/ais/dma/aisdk-2026-11-13.parquet" --only-show-errors
aws s3 cp "$root\.cache\stac" "s3://$bucket/stac" --recursive --only-show-errors
aws s3 ls "s3://$bucket/" --recursive --human-readable
