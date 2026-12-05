# Phase 3 gate: DRU deploy/replace/undeploy with auth, digest pinning, QA1 timing, QA4 isolation probe.
. "$PSScriptRoot\_env.ps1"
$fail = 0
$region = $Region
$RepoUri = $Stack['WorkerRepoUri']
Set-Alias -Name Check -Value Invoke-Check -Scope Script

$auth = @{ Authorization = "Bearer $(Get-DeployerToken)" }
Write-Host 'deployer token acquired'

# --- Push test images (user-side action: users push to the platform registry, then deploy) ---
Set-EcrDockerConfig
foreach ($img in @(@{t = 'echo-test'; d = 'workers/echo-container' }, @{t = 'qa4-probe'; d = 'workers/qa4-probe' })) {
    docker build -t "${RepoUri}:$($img.t)" $img.d
    if ($LASTEXITCODE -ne 0) { throw "docker build $($img.t) failed" }
    docker push "${RepoUri}:$($img.t)"
    if ($LASTEXITCODE -ne 0) { throw "docker push $($img.t) failed" }
}
Write-Host 'test images pushed'

function Cwl($id, $tag) {
    @{
        cwl = @{
            cwlVersion = 'v1.2'; class = 'Workflow'; id = $id
            label = "DRU test package $id"
            inputs = @{ message = @{ type = 'string' } }
            outputs = @{ result = @{ type = 'File' } }
            hints = @{
                'geoproc:substrate' = 'fargate'
                DockerRequirement = @{ dockerPull = "${RepoUri}:${tag}" }
                ResourceRequirement = @{ coresMin = 0.25; ramMin = 512 }
            }
        }
    } | ConvertTo-Json -Depth 8
}

Check 'unauthenticated deploy rejected (401)' {
    try {
        Invoke-WebRequest -Uri "$ApiUrl/processes" -Method Post -Body (Cwl 'nope' 'echo-test') -ContentType 'application/json'
        throw 'expected 401'
    } catch {
        if ($_.Exception.Response.StatusCode.value__ -ne 401) { throw "got $($_.Exception.Response.StatusCode.value__)" }
    }
}

$script:deployedDigest = $null
$script:qa1Start = Get-Date
Check 'QA1a: deploy accepted, digest pinned' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes" -Method Post -Headers $auth -Body (Cwl 'echo-test' 'echo-test') -ContentType 'application/json'
    if ($r.imageDigest -notlike 'sha256:*') { throw "no digest: $($r | ConvertTo-Json -Compress)" }
    $script:deployedDigest = $r.imageDigest
}

Check 'deployed process immediately listed + described' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes/echo-test"
    if ($r.inputs.message.schema.type -ne 'string') { throw 'generated description wrong' }
}

Check 'QA1b: deploy -> invocable -> successful < 5 min' {
    $body = @{ inputs = @{ message = 'dru-gate' } } | ConvertTo-Json
    $resp = Invoke-WebRequest -Uri "$ApiUrl/processes/echo-test/execution" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    $jobUrl = [string]$resp.Headers['Location']
    $deadline = (Get-Date).AddMinutes(5)
    do {
        Start-Sleep -Seconds 10
        $job = Invoke-RestMethod -Uri $jobUrl -Headers $auth
        if ($job.status -in @('failed', 'dismissed')) { throw "terminal $($job.status): $($job.failureCode)" }
    } until ($job.status -eq 'successful' -or (Get-Date) -gt $deadline)
    if ($job.status -ne 'successful') { throw "timed out in $($job.status)" }
    $elapsed = ((Get-Date) - $script:qa1Start).TotalSeconds
    Write-Host "      QA1 deploy->successful: $([math]::Round($elapsed)) s"
    if ($elapsed -gt 300) { throw "QA1 bound exceeded: $elapsed s" }
}

Check 'replace (PUT) bumps version, new digest pinned' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes/echo-test" -Method Put -Headers $auth -Body (Cwl 'echo-test' 'qa4-probe') -ContentType 'application/json'
    if ($r.version -eq '1.0.0') { throw 'version not bumped' }
    if ($r.imageDigest -eq $script:deployedDigest) { throw 'digest unchanged after replace' }
}

$script:probeJobUrl = $null
Check 'QA4: isolation probe runs as deployed package' {
    $r = Invoke-RestMethod -Uri "$ApiUrl/processes" -Method Post -Headers $auth -Body (Cwl 'qa4-probe' 'qa4-probe') -ContentType 'application/json'
    $body = @{ inputs = @{ message = 'probe' } } | ConvertTo-Json
    $resp = Invoke-WebRequest -Uri "$ApiUrl/processes/qa4-probe/execution" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    $script:probeJobUrl = [string]$resp.Headers['Location']
    $deadline = (Get-Date).AddMinutes(5)
    do {
        Start-Sleep -Seconds 10
        $job = Invoke-RestMethod -Uri $probeJobUrl -Headers $auth
        if ($job.status -in @('failed', 'dismissed')) { throw "terminal $($job.status): $($job.failureCode)" }
    } until ($job.status -eq 'successful' -or (Get-Date) -gt $deadline)
    if ($job.status -ne 'successful') { throw "timed out in $($job.status)" }
}

Check 'QA4: cross-prefix write and read DENIED, own write OK' {
    $res = Invoke-RestMethod -Uri "$probeJobUrl/results" -Headers $auth
    $report = Invoke-RestMethod -Uri $res.report.href
    if ($report.writeOwn -ne 'ok') { throw "writeOwn=$($report.writeOwn)" }
    if ($report.writeOther -ne 'denied') { throw "SECURITY: writeOther=$($report.writeOther)" }
    if ($report.readOther -ne 'denied') { throw "SECURITY: readOther=$($report.readOther)" }
}

Check 'undeploy (DELETE) retires process' {
    Invoke-RestMethod -Uri "$ApiUrl/processes/echo-test" -Method Delete -Headers $auth | Out-Null
    try {
        Invoke-RestMethod -Uri "$ApiUrl/processes/echo-test"
        throw 'expected 404 after undeploy'
    } catch {
        if ($_.Exception.Response.StatusCode.value__ -ne 404) { throw "got $($_.Exception.Response.StatusCode.value__)" }
    }
    Invoke-RestMethod -Uri "$ApiUrl/processes/qa4-probe" -Method Delete -Headers $auth | Out-Null
}

if ($fail -gt 0) { Write-Host "`n$fail check(s) failed"; exit 1 }
Write-Host "`nPhase 3 gate: ALL CHECKS PASSED"
