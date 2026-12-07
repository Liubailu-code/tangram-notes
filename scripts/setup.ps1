param([ValidateSet('lite','full')][string]$Route = '')
$ErrorActionPreference = 'Stop'

if (-not $Route) {
    $answer = Read-Host 'Deployment route [lite/full] (lite)'
    $Route = if ($answer) { $answer.ToLowerInvariant() } else { 'lite' }
}
if ($Route -notin @('lite','full')) { throw 'Route must be lite or full' }

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $root
$template = ".env.$Route.example"
if (-not (Test-Path -LiteralPath $template)) { throw "Missing $template" }
if (-not (Test-Path -LiteralPath '.env')) { Copy-Item -LiteralPath $template -Destination '.env' }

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

if ($Route -eq 'lite') {
    Set-EnvValue 'INTERNAL_API_TOKEN' (New-Secret)
    Set-EnvValue 'GATEWAY_API_TOKEN' (New-Secret)
    Set-EnvValue 'ASTRBOT_CALLBACK_TOKEN' (New-Secret)
    $vault = Read-Host 'Markdown vault directory (./data/vault)'
    if (-not $vault) { $vault = './data/vault' }
    Set-EnvValue 'MARKDOWN_VAULT_HOST_PATH' $vault
    $aiUrl = Read-Host 'AI base URL (blank disables AI)'
    if ($aiUrl) {
        Set-EnvValue 'AI_BASE_URL' $aiUrl
        Set-EnvValue 'AI_API_KEY' (Read-Host 'AI API key')
        Set-EnvValue 'AI_MODEL' (Read-Host 'AI model')
    }
    New-Item -ItemType Directory -Force -Path $vault, 'data/agent-lite' | Out-Null
    $file = 'deploy/compose.lite.yml'
} else {
    @('SIYUAN_ACCESS_AUTH_CODE','SIYUAN_API_TOKEN','POSTGRES_PASSWORD','REDIS_PASSWORD',
      'INTERNAL_API_TOKEN','GATEWAY_API_TOKEN','ASTRBOT_CALLBACK_TOKEN') | ForEach-Object {
        Set-EnvValue $_ (New-Secret)
    }
    New-Item -ItemType Directory -Force -Path 'data/postgres','data/redis',
      'data/siyuan/workspace','data/agent-spool' | Out-Null
    $file = 'deploy/compose.full.yml'
}

if (Get-Command docker -ErrorAction SilentlyContinue) {
    docker compose -f $file config --quiet
} else {
    Write-Warning 'Docker was not found. Install Docker Desktop/Engine before starting.'
}
Write-Host "Start with: docker compose -f $file up -d"
Write-Host 'Console: http://127.0.0.1:8000/console'
