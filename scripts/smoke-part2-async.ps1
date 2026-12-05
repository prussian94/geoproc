# Phase 2 gate: async execution plane — queue dispatch, Fargate run, completion, results, dismiss (QA6/QA2).
. "$PSScriptRoot\_env.ps1"
$fail = 0
$auth = @{ Authorization = "Bearer $(Get-DeployerToken)" }

Invoke-Check 'conformance declares job-list + dismiss' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/conformance"
    foreach ($c in @('job-list', 'dismiss')) {
        if (-not ($r.conformsTo -contains "http://www.opengis.net/spec/ogcapi-processes-1/1.0/conf/$c")) { throw "$c missing" }
    }
}

Invoke-Check 'echo-fargate listed as async-only' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes/echo-fargate"
    if ($r.jobControlOptions -contains 'sync-execute') { throw 'fargate-class process must not offer sync' }
}

$script:jobUrl = $null
Invoke-Check 'async submission returns 201 + Location + accepted' {
    $body = @{ inputs = @{ message = 'phase-2-gate' } } | ConvertTo-Json
    $resp = Invoke-WebRequest -Uri "$ApiUrl/processes/echo-fargate/execution" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    if ($resp.StatusCode -ne 201) { throw "status $($resp.StatusCode)" }
    $script:jobUrl = [string]$resp.Headers['Location']
    if (-not $jobUrl) { throw 'no Location header' }
    if (($resp.Content | ConvertFrom-Json).status -ne 'accepted') { throw 'not accepted' }
}

$script:job = $null
Invoke-Check 'job reaches successful (includes Fargate cold start)' {
    $script:job = Wait-OgcJob -JobUrl $jobUrl -Headers $auth -Minutes 5
}

Invoke-Check 'QA6: full lifecycle timestamp chain present and ordered' {
    $t = $job.timestamps
    foreach ($k in @('tSubmit', 'tDequeue', 'tTaskStart', 'tProcStart', 'tProcEnd', 'tPersist')) { if (-not $t.$k) { throw "missing $k" } }
    $order = @($t.tSubmit, $t.tDequeue, $t.tTaskStart, $t.tProcEnd, $t.tPersist) | ForEach-Object { [datetime]$_ }
    for ($i = 1; $i -lt $order.Count; $i++) { if ($order[$i] -lt $order[$i - 1]) { throw "out of order at $i" } }
}

Invoke-Check 'results: presigned URL, typed output, correct content' {
    $res = Invoke-RestMethod -Uri "$jobUrl/results" -Headers $auth
    if ($res.result.type -ne 'application/json') { throw "type=$($res.result.type)" }
    $content = Invoke-RestMethod -Uri $res.result.href
    if ($content.echoed.message -ne 'phase-2-gate') { throw 'content mismatch' }
}

Invoke-Check 'job list contains the job (caller-scoped)' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/jobs" -Headers $auth
    if (-not ($r.jobs.jobID -contains $job.jobID)) { throw 'job missing from list' }
}

Invoke-Check 'unauthenticated job access rejected (401)' {
    $code = Get-StatusCode { Invoke-RestMethod -Uri $jobUrl }
    if ($code -ne 401) { throw "got $code" }
}

Invoke-Check 'dismiss cancels a running job; completion does not overwrite' {
    $body = @{ inputs = @{ message = 'to-dismiss'; sleepSeconds = 60 } } | ConvertTo-Json
    $resp = Invoke-WebRequest -Uri "$ApiUrl/processes/echo-fargate/execution" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    $u = [string]$resp.Headers['Location']
    Start-Sleep -Seconds 15
    $d = Invoke-RestMethod -Uri $u -Method Delete -Headers $auth
    if ($d.status -ne 'dismissed') { throw "status=$($d.status)" }
    Start-Sleep -Seconds 20
    if ((Invoke-RestMethod -Uri $u -Headers $auth).status -ne 'dismissed') { throw 'dismissal overwritten' }
}

Invoke-Check 'unknown job returns OGC 404' {
    $code = Get-StatusCode { Invoke-RestMethod -Uri "$ApiUrl/jobs/00000000-0000-0000-0000-000000000000" -Headers $auth }
    if ($code -ne 404) { throw "got $code" }
}

if ($fail -gt 0) { Write-Host "`n$fail check(s) failed"; exit 1 }
Write-Host "`nPhase 2 gate: ALL CHECKS PASSED"
