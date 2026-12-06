param([ValidateSet('lite','full')][string]$Route = 'lite')
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath '.env')) {
    Copy-Item -LiteralPath '.env.example' -Destination '.env'
}

function New-Secret {
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    return ([Convert]::ToHexString($bytes)).ToLowerInvariant()
}

function Set-EnvValue([string]$Name, [string]$Value) {
    $lines = @(Get-Content -LiteralPath '.env')
    $found = $false
    $lines = $lines | ForEach-Object {
        if ($_ -match "^$Name=") { $found = $true; "$Name=$Value" } else { $_ }
    }
    if (-not $found) { $lines += "$Name=$Value" }
    Set-Content -LiteralPath '.env' -Value $lines -Encoding utf8NoBOM
}

Set-EnvValue 'INTERNAL_API_TOKEN' (New-Secret)
Set-EnvValue 'GATEWAY_API_TOKEN' (New-Secret)
Set-EnvValue 'ASTRBOT_CALLBACK_TOKEN' (New-Secret)

$file = if ($Route -eq 'lite') { 'deploy/compose.lite.yml' } else { 'deploy/compose.full.yml' }
Write-Host "Generated .env and selected the $Route deployment route."
Write-Host "Start with: docker compose -f $file up -d"
