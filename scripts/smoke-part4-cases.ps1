# Phase 4 gate: all three case-study packages run end-to-end as user-deployed services with plausible outputs.
. "$PSScriptRoot\_env.ps1"
$root = Split-Path $PSScriptRoot -Parent
$fail = 0
$auth = @{ Authorization = "Bearer $(Get-DeployerToken)" }

function Run-Case([string]$Id, [hashtable]$Inputs) {
    $body = @{ inputs = $Inputs } | ConvertTo-Json -Depth 5
    $resp = Invoke-WebRequest -Uri "$ApiUrl/processes/$Id/execution" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    $jobUrl = [string]$resp.Headers['Location']
    $job = Wait-OgcJob -JobUrl $jobUrl -Headers $auth -Minutes 12
    $res = Invoke-RestMethod -Uri "$jobUrl/results" -Headers $auth
    $sum = Invoke-RestMethod -Uri $res.summary.href
    $t = $job.timestamps
    $total = ([datetime]$t.tPersist - [datetime]$t.tSubmit).TotalSeconds
    $prov = ([datetime]$t.tProcStart - [datetime]$t.tTaskStart).TotalSeconds
    Write-Host ("      {0}: total {1:N0} s (provisioning {2:N0} s)" -f $Id, $total, $prov)
    return @{ job = $job; results = $res; summary = $sum }
}

Invoke-Check 'catalog lists all three case-study processes' {
    $ids = (Invoke-RestMethod -Uri "$ApiUrl/processes").processes.id
    foreach ($p in @('viewshed', 'vessel-density', 'ndvi-anomaly')) { if ($ids -notcontains $p) { throw "$p missing" } }
}

Invoke-Check 'descriptions expose CWL defaults (form generation input)' {
    $d = Invoke-RestMethod -Uri "$ApiUrl/processes/viewshed"
    if ($d.inputs.observerLat.schema.default -ne 40.2342) { throw 'default not exposed' }
}

Invoke-Check 'missing required / unknown input rejected (400)' {
    $code = Get-StatusCode { Invoke-RestMethod -Uri "$ApiUrl/processes/viewshed/execution" -Method Post -Headers $auth `
            -Body (@{ inputs = @{ bogus = 1 } } | ConvertTo-Json) -ContentType 'application/json' }
    if ($code -ne 400) { throw "got $code" }
}

$script:vs = $null
Invoke-Check 'viewshed (military): runs with defaults, plausible visibility' {
    $script:vs = Run-Case 'viewshed' @{}
    $s = $vs.summary
    if (-not $s.observerVisible) { throw 'observer cell not visible' }
    if ($s.visibleFraction -le 0.01 -or $s.visibleFraction -ge 0.99) { throw "implausible visibleFraction $($s.visibleFraction)" }
    $bytes = (Invoke-WebRequest -Uri $vs.results.viewshed.href -Headers @{ Range = 'bytes=0-3' }).RawContentStream.ToArray()
    if (-join ($bytes | ForEach-Object { [char]$_ }) -notin @("II*`0", "MM`0*")) { throw 'viewshed output is not a GeoTIFF' }
    Write-Host "      visible area $($s.visibleAreaKm2) km2 ($([math]::Round($s.visibleFraction * 100, 1)) % of range)"
}

Invoke-Check 'viewshed: observer outside the DEM fails with a readable message (statusInfo.message)' {
    # Regression for 2026-12-06: such a run used to "succeed" on a zero-filled window.
    $body = @{ inputs = @{ observerLon = 29.15167; observerLat = 41.15028 } } | ConvertTo-Json
    $resp = Invoke-WebRequest -Uri "$ApiUrl/processes/viewshed/execution" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    $jobUrl = [string]$resp.Headers['Location']
    $deadline = (Get-Date).AddMinutes(5)
    do { Start-Sleep -Seconds 10; $job = Invoke-RestMethod -Uri $jobUrl -Headers $auth } until ($job.status -notin @('accepted', 'running') -or (Get-Date) -gt $deadline)
    if ($job.status -ne 'failed') { throw "expected failed, got $($job.status)" }
    if ($job.message -notlike '*outside the DEM extent*') { throw "message '$($job.message)'" }
    Write-Host "      message: $($job.message)"
}

$script:vd = $null
Invoke-Check 'vessel-density (marine): runs with defaults, grid consistent' {
    $script:vd = Run-Case 'vessel-density' @{}
    $s = $vd.summary
    $grid = Invoke-RestMethod -Uri $vd.results.density.href
    $sumCells = ($grid.features | Measure-Object -Property { $_.properties.value } -Sum).Sum
    if ($grid.features.Count -ne $s.cells) { throw "feature count $($grid.features.Count) != summary.cells $($s.cells)" }
    if ($sumCells -ne $s.positions) { throw "sum(values)=$sumCells != positions $($s.positions)" }
    Write-Host "      $($s.positions) positions in $($s.cells) cells; runtime $($s.runtime)"
}

Invoke-Check 'vessel-density baseline: local DuckDB on the same GeoParquet reproduces totals' {
    $s = $vd.summary
    $inv = [cultureinfo]::InvariantCulture  # Turkish locale would emit decimal commas into the SQL
    # ConvertFrom-Json turns ISO strings into DateTime; render them back invariantly.
    $iso = { param($v) if ($v -is [datetime]) { $v.ToString('yyyy-MM-ddTHH:mm:ss', $inv) } else { [string]$v } }
    $start = & $iso $s.start
    $end = & $iso $s.end
    $py = @"
import duckdb
r = duckdb.sql('''SELECT count(*) n, count(DISTINCT (floor(lon/$($s.gridDegLon.ToString('R', $inv))), floor(lat/$($s.gridDegLat.ToString('R', $inv))))) c
FROM read_parquet('$($root.Replace('\','/'))/.cache/ais/aisdk-2026-11-13.parquet')
WHERE ts >= TIMESTAMP '$start' AND ts < TIMESTAMP '$end' ''').fetchall()[0]
print(r[0], r[1])
"@
    $out = ($py | uv run --with duckdb python -) -split ' '
    if ([long]$out[0] -ne [long]$s.positions) { throw "local positions $($out[0]) != service $($s.positions)" }
    if ([long]$out[1] -ne [long]$s.cells) { throw "local cells $($out[1]) != service $($s.cells)" }
    Write-Host "      local baseline: $($out[0]) positions / $($out[1]) cells - exact match"
}

Invoke-Check 'vessel-density customization: ship-type filter narrows result' {
    $cargo = Run-Case 'vessel-density' @{ shipType = 'Cargo'; cellSize = 5000 }
    if ($cargo.summary.positions -ge $vd.summary.positions) { throw 'filter did not narrow' }
    if ($cargo.summary.positions -le 0) { throw 'no cargo positions' }
}

Invoke-Check 'ndvi-anomaly (agriculture): live STAC discovery, plausible NDVI' {
    $nd = Run-Case 'ndvi-anomaly' @{}
    $s = $nd.summary
    if ($s.baselineScenes.Count -lt 1 -or $s.analysisScenes.Count -lt 1) { throw 'no scenes used' }
    if ($s.meanNdviBaseline -lt -0.2 -or $s.meanNdviBaseline -gt 0.95) { throw "implausible baseline NDVI $($s.meanNdviBaseline)" }
    if ($s.validFraction -lt 0.3) { throw "too little valid data: $($s.validFraction)" }
    $ex = Invoke-RestMethod -Uri $nd.results.exceedance.href
    if ($ex.type -ne 'FeatureCollection') { throw 'exceedance not a FeatureCollection' }
    Write-Host "      scenes $($s.baselineScenes.Count)+$($s.analysisScenes.Count); NDVI $($s.meanNdviBaseline) -> $($s.meanNdviAnalysis); loss $($s.lossAreaHa) ha in $($s.lossPolygons) polygons"
}

if ($fail -gt 0) { Write-Host "`n$fail check(s) failed"; exit 1 }
Write-Host "`nPhase 4 gate: ALL CHECKS PASSED"
