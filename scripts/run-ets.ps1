# OGC ETS (TEAM Engine) compliance run, thesis 5.5. Two subjects:
#  1. the deployed API (gateway + JWT authorizer)  -> execution/job classes answer 401 by design;
#  2. the same facade code served locally without the authorizer (same tables/queue/functions);
#  3. that local facade again with echoprocessid=echo-fargate: `echo` is sync-only (Lambda), and the ETS
#     judges async support from the echo process alone, so only this subject exercises the async path.
param(
    [switch]$LocalOnly,
    [ValidateSet('deployed', 'local', 'local-async')][string[]]$Subjects = @('deployed', 'local', 'local-async')
)
if ($LocalOnly) { $Subjects = $Subjects | Where-Object { $_ -ne 'deployed' } }
. "$PSScriptRoot\_env.ps1"
$root = Split-Path $PSScriptRoot -Parent
$results = Join-Path $root 'eval\results'
$ets = 'geoproc-ets'
$basic = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('ogctest:ogctest'))  # ETS image default login

docker rm -f $ets 2>$null | Out-Null
docker run -d --name $ets -p 127.0.0.1:8081:8080 ogccite/ets-ogcapi-processes10:latest | Out-Null
Start-Sleep -Seconds 40

function Invoke-Ets([string]$Iut, [string]$OutFile, [string]$EchoId = 'echo') {
    $q = "iut=$([uri]::EscapeDataString($Iut))&echoprocessid=$EchoId&testallprocesses=true"
    Invoke-WebRequest "http://127.0.0.1:8081/teamengine/rest/suites/ogcapi-processes-1.0/run?$q" -UseBasicParsing `
        -Headers @{ Authorization = "Basic $basic"; Accept = 'application/xml' } -TimeoutSec 1800 -OutFile $OutFile
    [xml]$x = Get-Content $OutFile
    $r = $x.'testng-results'
    Write-Host "ETS $Iut : total $($r.total) passed $($r.passed) failed $($r.failed) skipped $($r.skipped)"
}

if ($Subjects -contains 'deployed') { Invoke-Ets "$ApiUrl/" (Join-Path $results 'compliance-ets-testng.xml') }
if (-not ($Subjects | Where-Object { $_ -like 'local*' })) { docker rm -f $ets | Out-Null; return }

# Facade without the gateway: environment copied from the deployed function, operator credentials.
$fn = aws cloudformation describe-stack-resources --stack-name GeoprocPlatform --region $Region `
    --query "StackResources[?ResourceType=='AWS::Lambda::Function' && starts_with(LogicalResourceId, 'Facade')].PhysicalResourceId" --output text
$vars = (aws lambda get-function-configuration --function-name $fn --region $Region --query 'Environment.Variables' --output json | ConvertFrom-Json)
$creds = aws configure export-credentials --profile $env:AWS_PROFILE --format process | ConvertFrom-Json
$psi = @{ FilePath = 'pnpm.cmd'; ArgumentList = @('--filter', 'facade', 'exec', 'tsx', 'scripts/serve-local.ts'); PassThru = $true; NoNewWindow = $true }
foreach ($p in $vars.PSObject.Properties) { Set-Item "env:$($p.Name)" $p.Value }
$env:AWS_ACCESS_KEY_ID = $creds.AccessKeyId; $env:AWS_SECRET_ACCESS_KEY = $creds.SecretAccessKey; $env:AWS_SESSION_TOKEN = $creds.SessionToken
$env:PORT = '3000'; $env:HOST = '127.0.0.1'
$env:PUBLIC_BASE_URL = 'http://host.docker.internal:3000'  # links/Location the ETS container can follow
$proc = Start-Process @psi -WorkingDirectory $root
try {
    Start-Sleep -Seconds 8
    if ($Subjects -contains 'local') { Invoke-Ets 'http://host.docker.internal:3000/' (Join-Path $results 'compliance-ets-local-testng.xml') }
    if ($Subjects -contains 'local-async') {
        Invoke-Ets 'http://host.docker.internal:3000/' (Join-Path $results 'compliance-ets-local-async-testng.xml') 'echo-fargate'
    }
} finally {
    Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*serve-local.ts*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    Remove-Item env:AWS_ACCESS_KEY_ID, env:AWS_SECRET_ACCESS_KEY, env:AWS_SESSION_TOKEN, env:PUBLIC_BASE_URL -ErrorAction SilentlyContinue
    docker rm -f $ets | Out-Null
}
