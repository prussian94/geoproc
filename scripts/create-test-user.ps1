# Creates (or resets) the UI test user. The generated password is written only to .cache/test-user.json
# (gitignored) and is never printed.
. "$PSScriptRoot\_env.ps1"
$root = Split-Path $PSScriptRoot -Parent
$user = 'e2e-tester@example.com'  # RFC 2606 reserved domain; invitation mail is suppressed

$chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
$rand = -join (1..20 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
$password = "Gp!$rand" + '9a'

$pool = $Stack['UserPoolId']
aws cognito-idp admin-get-user --user-pool-id $pool --username $user --region $Region 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
    aws cognito-idp admin-create-user --user-pool-id $pool --username $user --message-action SUPPRESS `
        --user-attributes "Name=email,Value=$user" "Name=email_verified,Value=true" --region $Region | Out-Null
}
aws cognito-idp admin-set-user-password --user-pool-id $pool --username $user --password $password --permanent --region $Region
if ($LASTEXITCODE -ne 0) { throw 'failed to set test user password' }

New-Item -ItemType Directory -Force -Path "$root\.cache" | Out-Null
@{ username = $user; password = $password; uiUrl = $Stack['UiUrl'] } | ConvertTo-Json | Set-Content "$root\.cache\test-user.json"
Write-Host "test user ready: $user (credentials in .cache/test-user.json)"
