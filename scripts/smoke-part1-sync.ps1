# Phase 1 gate: list, describe, and sync-execute the seeded echo process (Part 1 core, sync path).
param([Parameter(Mandatory = $true)][string]$ApiUrl)

$ErrorActionPreference = 'Stop'
$fail = 0

function Check($name, $scriptblock) {
    try {
        & $scriptblock
        Write-Host "PASS  $name"
    } catch {
        Write-Host "FAIL  $name : $($_.Exception.Message)"
        $script:fail++
    }
}

Check 'landing page' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/"
    if (-not ($r.links.rel -contains 'http://www.opengis.net/def/rel/ogc/1.0/processes')) { throw 'missing processes link' }
}

Check 'conformance declares core' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/conformance"
    if (-not ($r.conformsTo -contains 'http://www.opengis.net/spec/ogcapi-processes-1/1.0/conf/core')) { throw 'core missing' }
}

Check 'openapi served' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/api"
    if ($r.openapi -notlike '3.0*') { throw "unexpected openapi version: $($r.openapi)" }
}

Check 'process list contains echo' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes"
    if (-not ($r.processes.id -contains 'echo')) { throw 'echo not listed' }
}

Check 'process description generated from descriptor' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes/echo"
    if ($r.inputs.message.schema.type -ne 'string') { throw 'generated input schema wrong' }
}

Check 'unknown process returns OGC 404' {
    try {
        Invoke-RestMethod -Uri "$ApiUrl/processes/nope"
        throw 'expected 404'
    } catch {
        if ($_.Exception.Response.StatusCode.value__ -ne 404) { throw "got $($_.Exception.Response.StatusCode.value__)" }
    }
}

Check 'sync execution echoes' {
    $body = @{ inputs = @{ message = 'phase-1-gate' } } | ConvertTo-Json
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes/echo/execution" -Method Post -Body $body -ContentType 'application/json'
    if ($r.echoed -ne 'phase-1-gate') { throw "echoed='$($r.echoed)'" }
}

if ($fail -gt 0) { Write-Host "`n$fail check(s) failed"; exit 1 }
Write-Host "`nPhase 1 gate: ALL CHECKS PASSED"
