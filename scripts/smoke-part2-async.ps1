# Phase 2 gate: async execution plane — queue dispatch, Fargate run, completion, results, dismiss (QA6/QA2).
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

Check 'conformance now declares job-list + dismiss' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/conformance"
    foreach ($c in @('job-list', 'dismiss')) {
        if (-not ($r.conformsTo -contains "http://www.opengis.net/spec/ogcapi-processes-1/1.0/conf/$c")) { throw "$c missing" }
    }
}

Check 'echo-fargate listed as async-only' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes/echo-fargate"
    if ($r.jobControlOptions -contains 'sync-execute') { throw 'fargate-class process must not offer sync' }
}

$script:jobUrl = $null
Check 'async submission returns 201 + Location + accepted' {
    $body = @{ inputs = @{ message = 'phase-2-gate' } } | ConvertTo-Json
    $resp = Invoke-WebRequest -Uri "$ApiUrl/processes/echo-fargate/execution" -Method Post -Body $body -ContentType 'application/json'
    if ($resp.StatusCode -ne 201) { throw "status $($resp.StatusCode)" }
    $script:jobUrl = [string]$resp.Headers['Location']
    if (-not $jobUrl) { throw 'no Location header' }
    $info = $resp.Content | ConvertFrom-Json
    if ($info.status -ne 'accepted') { throw "status=$($info.status)" }
}

$script:job = $null
Check 'job reaches successful (polling, max 5 min — includes Fargate cold start)' {
    $deadline = (Get-Date).AddMinutes(5)
    do {
        Start-Sleep -Seconds 10
        $script:job = Invoke-RestMethod -Uri "$jobUrl"
        if ($job.status -in @('failed', 'dismissed')) { throw "terminal status $($job.status) (failureCode: $($job.failureCode))" }
    } until ($job.status -eq 'successful' -or (Get-Date) -gt $deadline)
    if ($job.status -ne 'successful') { throw "timed out in status $($job.status)" }
}

Check 'QA6: full lifecycle timestamp chain present and ordered' {
    $t = $job.timestamps
    foreach ($k in @('tSubmit', 'tDequeue', 'tTaskStart', 'tProcStart', 'tProcEnd', 'tPersist')) {
        if (-not $t.$k) { throw "missing $k" }
    }
    $order = @($t.tSubmit, $t.tDequeue, $t.tTaskStart, $t.tProcEnd, $t.tPersist) | ForEach-Object { [datetime]$_ }
    for ($i = 1; $i -lt $order.Count; $i++) {
        if ($order[$i] -lt $order[$i - 1]) { throw "timestamps out of order at index $i" }
    }
}

Check 'results endpoint returns presigned URL with correct content' {
    $res = Invoke-RestMethod -Uri "$jobUrl/results"
    if (-not $res.result.href) { throw 'no result href' }
    $content = Invoke-RestMethod -Uri $res.result.href
    if ($content.echoed.message -ne 'phase-2-gate') { throw "content mismatch: $($content | ConvertTo-Json -Compress)" }
}

Check 'job list contains the job' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/jobs"
    if (-not ($r.jobs.jobID -contains $job.jobID)) { throw 'job missing from list' }
}

Check 'dismiss cancels a queued/running job' {
    $body = @{ inputs = @{ message = 'to-dismiss'; sleepSeconds = 60 } } | ConvertTo-Json
    $resp = Invoke-WebRequest -Uri "$ApiUrl/processes/echo-fargate/execution" -Method Post -Body $body -ContentType 'application/json'
    $dismissUrl = [string]$resp.Headers['Location']
    Start-Sleep -Seconds 15  # let it reach running
    $d = Invoke-RestMethod -Uri $dismissUrl -Method Delete
    if ($d.status -ne 'dismissed') { throw "status=$($d.status)" }
    Start-Sleep -Seconds 20  # completion event must NOT overwrite dismissed
    $after = Invoke-RestMethod -Uri $dismissUrl
    if ($after.status -ne 'dismissed') { throw "dismissal overwritten to $($after.status)" }
}

Check 'unknown job returns OGC 404' {
    try {
        Invoke-RestMethod -Uri "$ApiUrl/jobs/00000000-0000-0000-0000-000000000000"
        throw 'expected 404'
    } catch {
        if ($_.Exception.Response.StatusCode.value__ -ne 404) { throw "got $($_.Exception.Response.StatusCode.value__)" }
    }
}

if ($fail -gt 0) { Write-Host "`n$fail check(s) failed"; exit 1 }
Write-Host "`nPhase 2 gate: ALL CHECKS PASSED"
