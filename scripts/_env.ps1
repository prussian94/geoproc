# Shared helpers for smoke/deploy scripts: stack outputs, deployer token, ECR docker auth, job polling.
$ErrorActionPreference = 'Stop'
$Region = 'eu-north-1'
if (-not $env:AWS_PROFILE) { $env:AWS_PROFILE = 'geoproc-cloud' }
$env:AWS_REGION = $Region

$outs = aws cloudformation describe-stacks --stack-name GeoprocPlatform --region $Region --query 'Stacks[0].Outputs' --output json | ConvertFrom-Json
$Stack = @{}
foreach ($o in $outs) { $Stack[$o.OutputKey] = $o.OutputValue }
$ApiUrl = $Stack['ApiUrl']

function Get-DeployerToken {
    $secret = aws cognito-idp describe-user-pool-client --user-pool-id $Stack['UserPoolId'] --client-id $Stack['DeployerClientId'] `
        --region $Region --query 'UserPoolClient.ClientSecret' --output text
    $basic = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$($Stack['DeployerClientId']):$secret"))
    $tok = Invoke-RestMethod -Uri $Stack['TokenUrl'] -Method Post -Headers @{ Authorization = "Basic $basic" } `
        -ContentType 'application/x-www-form-urlencoded' -Body 'grant_type=client_credentials&scope=geoproc/deploy'
    return $tok.access_token
}

# Docker Desktop's credential helper intermittently fails to store ECR tokens; write auth directly instead.
function Set-EcrDockerConfig {
    $env:DOCKER_CONFIG = Join-Path $env:TEMP 'geoproc-docker-config'
    New-Item -ItemType Directory -Force -Path $env:DOCKER_CONFIG | Out-Null
    $registry = $Stack['WorkerRepoUri'].Split('/')[0]
    $pw = aws ecr get-login-password --region $Region
    $auth = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("AWS:$pw"))
    @{ auths = @{ $registry = @{ auth = $auth } } } | ConvertTo-Json -Depth 4 |
        Set-Content -Path (Join-Path $env:DOCKER_CONFIG 'config.json')
}

function Wait-OgcJob([string]$JobUrl, [hashtable]$Headers, [int]$Minutes = 10) {
    $deadline = (Get-Date).AddMinutes($Minutes)
    do {
        Start-Sleep -Seconds 10
        $job = Invoke-RestMethod -Uri $JobUrl -Headers $Headers
        if ($job.status -in @('failed', 'dismissed')) { throw "terminal $($job.status): $($job.failureCode)" }
    } until ($job.status -eq 'successful' -or (Get-Date) -gt $deadline)
    if ($job.status -ne 'successful') { throw "timed out in $($job.status)" }
    return $job
}

function Invoke-Check([string]$Name, [scriptblock]$Body) {
    try {
        & $Body
        Write-Host "PASS  $Name"
    } catch {
        Write-Host "FAIL  $Name : $($_.Exception.Message)"
        $script:fail++
    }
}

function Get-StatusCode([scriptblock]$Request) {
    try { & $Request | Out-Null; return 200 } catch { return $_.Exception.Response.StatusCode.value__ }
}
