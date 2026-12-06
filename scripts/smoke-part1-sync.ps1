# Phase 1 gate: list, describe, and execute the seeded echo process (Part 1 core: sync path, and
# async on Prefer: respond-async via Lambda destinations, added 2026-12-06).
. "$PSScriptRoot\_env.ps1"
$fail = 0
$auth = @{ Authorization = "Bearer $(Get-DeployerToken)" }

Invoke-Check 'landing page' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/"
    if (-not ($r.links.rel -contains 'http://www.opengis.net/def/rel/ogc/1.0/processes')) { throw 'missing processes link' }
}

Invoke-Check 'conformance declares core' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/conformance"
    if (-not ($r.conformsTo -contains 'http://www.opengis.net/spec/ogcapi-processes-1/1.0/conf/core')) { throw 'core missing' }
}

Invoke-Check 'openapi served' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/api"
    if ($r.openapi -notlike '3.0*') { throw "unexpected openapi version: $($r.openapi)" }
}

Invoke-Check 'process list contains echo (public read)' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes"
    if (-not ($r.processes.id -contains 'echo')) { throw 'echo not listed' }
}

Invoke-Check 'process description generated from descriptor' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes/echo"
    if ($r.inputs.message.schema.type -ne 'string') { throw 'generated input schema wrong' }
}

Invoke-Check 'unknown process returns OGC 404' {
    $code = Get-StatusCode { Invoke-RestMethod -Uri "$ApiUrl/processes/nope" }
    if ($code -ne 404) { throw "got $code" }
}

Invoke-Check 'unauthenticated execution rejected (401)' {
    $body = @{ inputs = @{ message = 'x' } } | ConvertTo-Json
    $code = Get-StatusCode { Invoke-RestMethod -Uri "$ApiUrl/processes/echo/execution" -Method Post -Body $body -ContentType 'application/json' }
    if ($code -ne 401) { throw "got $code" }
}

Invoke-Check 'sync execution, default response=raw: bare value, no job created' {
    $body = @{ inputs = @{ message = 'phase-1-gate' } } | ConvertTo-Json
    $r = Invoke-WebRequest -Uri "$ApiUrl/processes/echo/execution" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    $ct = [string]($r.Headers['Content-Type'] | Select-Object -First 1)
    if ($ct -notlike 'text/plain*') { throw "content-type '$ct'" }
    if ($r.Content -ne 'phase-1-gate') { throw "body '$($r.Content)'" }
    if ($r.Headers['Link']) { throw 'unexpected Link header (sync executions create no OGC job)' }
}

Invoke-Check 'sync execution, response=document: results document with the requested outputs only' {
    $body = @{ inputs = @{ message = 'phase-1-doc' }; response = 'document' } | ConvertTo-Json
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes/echo/execution" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    if ($r.echoed -ne 'phase-1-doc') { throw "echoed='$($r.echoed)'" }
    $extra = @($r.PSObject.Properties.Name | Where-Object { $_ -ne 'echoed' })
    if ($extra.Count -gt 0) { throw "undeclared outputs returned: $($extra -join ', ')" }
}

Invoke-Check 'async execution on request (Prefer: respond-async): 201, monitor link, echoed result' {
    $body = @{ inputs = @{ message = 'phase-1-async' } } | ConvertTo-Json
    $h = $auth + @{ Prefer = 'respond-async' }
    $r = Invoke-WebRequest -Uri "$ApiUrl/processes/echo/execution" -Method Post -Headers $h -Body $body -ContentType 'application/json'
    if ($r.StatusCode -ne 201) { throw "status $($r.StatusCode)" }
    $loc = [string]($r.Headers['Location'] | Select-Object -First 1)
    if (-not $loc) { throw 'no Location header' }
    $s = $r.Content | ConvertFrom-Json
    if ($s.status -notin @('accepted', 'running', 'successful')) { throw "initial status $($s.status)" }
    if ($s.status -ne 'successful' -and -not ($s.links.rel -contains 'monitor')) { throw 'no monitor link while in progress' }
    $job = Wait-OgcJob $loc $auth 2
    $res = Invoke-RestMethod -Uri "$loc/results" -Headers $auth
    if ($res.echoed -ne 'phase-1-async') { throw "echoed='$($res.echoed)'" }
}

Invoke-Check 'CORS preflight answered for browser clients' {
    $r = Invoke-WebRequest -Uri "$ApiUrl/processes/echo/execution" -Method Options -Headers @{
        Origin = 'https://example.org'; 'Access-Control-Request-Method' = 'POST'; 'Access-Control-Request-Headers' = 'authorization,content-type' }
    if (-not $r.Headers['Access-Control-Allow-Origin']) { throw 'no Access-Control-Allow-Origin' }
}

if ($fail -gt 0) { Write-Host "`n$fail check(s) failed"; exit 1 }
Write-Host "`nPhase 1 gate: ALL CHECKS PASSED"
