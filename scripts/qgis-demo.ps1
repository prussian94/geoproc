# Figure 4.2: QGIS 3.44 (QGIS's own Python + network stack) as client of the deployed OGC API.
. "$PSScriptRoot\_env.ps1"
$qgisPy = Get-ChildItem 'C:\Program Files\QGIS*\bin\python-qgis*.bat' | Select-Object -First 1
if (-not $qgisPy) { throw 'QGIS not found' }
$env:GEOPROC_API = $ApiUrl
$env:GEOPROC_TOKEN = Get-DeployerToken
try {
    & $qgisPy.FullName (Join-Path (Split-Path $PSScriptRoot -Parent) 'eval\qgis_client_demo.py')
} finally {
    Remove-Item env:GEOPROC_TOKEN -ErrorAction SilentlyContinue
}
