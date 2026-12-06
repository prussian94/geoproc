# OGC ETS (TEAM Engine) compliance run, thesis 5.5. The ETS has no auth parameter. Subjects:
#  deployed        the deployed API through scripts/ets-auth-proxy.mjs (bearer token injected, API origin rewritten
#                  to the proxy): exercises API Gateway + JWT authorizer + facade Lambda unchanged (default);
#  local           the same facade code served locally without the authorizer (same tables/queue/functions) (default);
#  deployed-noauth the deployed API directly: execution/job tests answer 401 by design (optional);
#  local-async     local facade with echoprocessid=echo-fargate, the container path (optional; the ETS stops polling
#                  after 20 s, a Fargate job needs ~28 s, so two async tests time out).
param(
    [switch]$LocalOnly,
    [ValidateSet('deployed', 'local', 'deployed-noauth', 'local-async')][string[]]$Subjects = @('deployed', 'local'),
    [string]$EtsImage = 'ogccite/ets-ogcapi-processes10:latest'
)
if ($LocalOnly) { $Subjects = $Subjects | Where-Object { $_ -like 'local*' } }
. "$PSScriptRoot\_env.ps1"
$root = Split-Path $PSScriptRoot -Parent
$results = Join-Path $root 'eval\results'
$ets = 'geoproc-ets'
# A patched ETS (eval/ets-patch) writes separate result files; the official ETS results are kept.
$suffix = if ($EtsImage -like 'geoproc/*') { '-patched' } else { '' }
$basic = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('ogctest:ogctest'))  # ETS image default login

docker rm -f $ets 2>$null | Out-Null
docker run -d --name $ets -p 127.0.0.1:8081:8080 $EtsImage | Out-Null
Write-Host "ETS image: $EtsImage $(docker image inspect $EtsImage --format '{{.RepoDigests}} {{.Id}}')"
Start-Sleep -Seconds 40

function Invoke-Ets([string]$Iut, [string]$OutFile, [string]$EchoId = 'echo') {
    $q = "iut=$([uri]::EscapeDataString($Iut))&echoprocessid=$EchoId&testallprocesses=true"
    Invoke-WebRequest "http://127.0.0.1:8081/teamengine/rest/suites/ogcapi-processes-1.0/run?$q" -UseBasicParsing `
        -Headers @{ Authorization = "Basic $basic"; Accept = 'application/xml' } -TimeoutSec 1800 -OutFile $OutFile
    [xml]$x = Get-Content $OutFile
    $r = $x.'testng-results'
    Write-Host "ETS $Iut ($EchoId) : total $($r.total) passed $($r.passed) failed $($r.failed) skipped $($r.skipped)"
}

try {
    if ($Subjects -contains 'deployed') {
        $env:UPSTREAM = $ApiUrl; $env:PUBLIC = 'http://host.docker.internal:8090'; $env:PORT = '8090'
        $env:TOKEN = Get-DeployerToken
        Start-Process node -ArgumentList "$PSScriptRoot\ets-auth-proxy.mjs" -NoNewWindow -RedirectStandardOutput "$env:TEMP\ets-auth-proxy.log" | Out-Null
        Start-Sleep -Seconds 2
        try { Invoke-Ets 'http://host.docker.internal:8090/' (Join-Path $results "compliance-ets$suffix-testng.xml") }
        finally {
            Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*ets-auth-proxy.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
            Remove-Item env:UPSTREAM, env:PUBLIC, env:TOKEN, env:PORT -ErrorAction SilentlyContinue
        }
    }
    if ($Subjects -contains 'deployed-noauth') { Invoke-Ets "$ApiUrl/" (Join-Path $results "compliance-ets-noauth$suffix-testng.xml") }

    if ($Subjects | Where-Object { $_ -like 'local*' }) {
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
        Start-Process @psi -WorkingDirectory $root | Out-Null
        try {
            Start-Sleep -Seconds 8
            if ($Subjects -contains 'local') { Invoke-Ets 'http://host.docker.internal:3000/' (Join-Path $results "compliance-ets-local$suffix-testng.xml") }
            if ($Subjects -contains 'local-async') {
                Invoke-Ets 'http://host.docker.internal:3000/' (Join-Path $results "compliance-ets-local-async$suffix-testng.xml") 'echo-fargate'
            }
        } finally {
            Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*serve-local.ts*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
            Remove-Item env:AWS_ACCESS_KEY_ID, env:AWS_SECRET_ACCESS_KEY, env:AWS_SESSION_TOKEN, env:PUBLIC_BASE_URL, env:PORT, env:HOST -ErrorAction SilentlyContinue
        }
    }
} finally {
    docker rm -f $ets | Out-Null
}
