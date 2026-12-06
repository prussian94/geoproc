# Deploys the three case-study packages exactly as an end user would: push image, POST/PUT the CWL package.
param([string[]]$Only = @('viewshed', 'vessel-density', 'ndvi-anomaly'))
. "$PSScriptRoot\_env.ps1"
$root = Split-Path $PSScriptRoot -Parent
$repo = $Stack['WorkerRepoUri']
$auth = @{ Authorization = "Bearer $(Get-DeployerToken)" }
Set-EcrDockerConfig

foreach ($name in $Only) {
    $dir = Join-Path $root "workers\$name"
    Write-Host "== ${name}: build + push"
    docker build -t "${repo}:$name" $dir
    if ($LASTEXITCODE -ne 0) { throw "docker build $name failed" }
    docker push "${repo}:$name"
    if ($LASTEXITCODE -ne 0) { throw "docker push $name failed" }

    # Wait for the ECR scan before deploying, so the server-side scan gate judges a COMPLETE scan
    # (the gate lets a still-pending scan through by prototype policy; ADR-0005 item 17).
    $deadline = (Get-Date).AddMinutes(10)
    do {
        Start-Sleep -Seconds 10
        $scan = aws ecr describe-image-scan-findings --repository-name $repo.Split('/')[-1] --image-id "imageTag=$name" `
            --region $Region --query '{s:imageScanStatus.status,c:imageScanFindings.findingSeverityCounts.CRITICAL}' --output json 2>$null | ConvertFrom-Json
    } until ($scan.s -in @('COMPLETE', 'FAILED', 'UNSUPPORTED_IMAGE') -or (Get-Date) -gt $deadline)
    Write-Host "   scan ${name}: $($scan.s), CRITICAL $([int]$scan.c)"
    if ($scan.s -ne 'COMPLETE') { throw "image scan for $name did not complete ($($scan.s))" }

    $cwl = (Get-Content (Join-Path $dir 'package.cwl.json') -Raw).
        Replace('{{REPO_URI}}', $repo).Replace('{{DATA_BUCKET}}', $Stack['DataBucketName']) | ConvertFrom-Json
    $body = @{ cwl = $cwl } | ConvertTo-Json -Depth 10

    $exists = (Get-StatusCode { Invoke-RestMethod -Uri "$ApiUrl/processes/$name" }) -eq 200
    if ($exists) {
        $r = Invoke-RestMethod -Uri "$ApiUrl/processes/$name" -Method Put -Headers $auth -Body $body -ContentType 'application/json'
    } else {
        $r = Invoke-RestMethod -Uri "$ApiUrl/processes" -Method Post -Headers $auth -Body $body -ContentType 'application/json'
    }
    Write-Host "== ${name}: deployed v$($r.version) $($r.imageDigest)"
}
