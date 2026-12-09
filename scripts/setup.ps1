param([ValidateSet('lite','full')][string]$Route = '', [switch]$NonInteractive)
$ErrorActionPreference = 'Stop'

if (-not $Route) {
    $answer = if (-not $NonInteractive) { Read-Host 'Deployment route [lite/full] (lite)' }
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
    $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
    return ([BitConverter]::ToString($bytes).Replace('-', '')).ToLowerInvariant()
}
function Set-EnvValue([string]$Name, [string]$Value) {
    $lines = @(Get-Content -LiteralPath '.env')
    $found = $false
    $lines = $lines | ForEach-Object {
        if ($_ -match "^$Name=") { $found = $true; "$Name=$Value" } else { $_ }
    }
    if (-not $found) { $lines += "$Name=$Value" }
    Set-Content -LiteralPath '.env' -Value $lines -Encoding UTF8
}
function Get-EnvValue([string]$Name) {
    $line = Get-Content -LiteralPath '.env' | Where-Object { $_ -like "$Name=*" } | Select-Object -Last 1
    if ($line) { $line.Substring($Name.Length + 1) }
}
function Initialize-Secret([string]$Name) {
    $current = Get-EnvValue $Name
    if (-not $current -or $current -eq 'CHANGE_ME') {
        Set-EnvValue $Name (New-Secret)
    }
}

if ($Route -eq 'lite') {
    @('INTERNAL_API_TOKEN','GATEWAY_API_TOKEN','ASTRBOT_CALLBACK_TOKEN') | ForEach-Object {
        Initialize-Secret $_
    }
    if (-not $NonInteractive) {
        $vaultInput = Read-Host 'Markdown vault directory (blank keeps the current path or ./data/vault)'
        if ($vaultInput) { Set-EnvValue 'MARKDOWN_VAULT_HOST_PATH' $vaultInput }
        $aiUrl = Read-Host 'AI base URL (blank keeps the current setting)'
        if ($aiUrl) {
            Set-EnvValue 'AI_BASE_URL' $aiUrl
            Set-EnvValue 'AI_API_KEY' (Read-Host 'AI API key')
            Set-EnvValue 'AI_MODEL' (Read-Host 'AI model')
        }
    }
    $vault = Get-EnvValue 'MARKDOWN_VAULT_HOST_PATH'
    if (-not $vault) { $vault = './data/vault' }
    New-Item -ItemType Directory -Force -Path $vault, 'data/agent-lite' | Out-Null
    $composeArgs = @()
} else {
    @('SIYUAN_ACCESS_AUTH_CODE','POSTGRES_PASSWORD','REDIS_PASSWORD',
      'INTERNAL_API_TOKEN','GATEWAY_API_TOKEN','ASTRBOT_CALLBACK_TOKEN') | ForEach-Object {
        Initialize-Secret $_
    }
    if (Select-String -LiteralPath '.env' -Quiet -Pattern '^\s*\w+\s*=\s*(?:"CHANGE_ME"|''CHANGE_ME''|CHANGE_ME)\s*(?:#.*)?$') {
        throw 'Replace remaining CHANGE_ME placeholders in .env before starting Full.'
    }
    New-Item -ItemType Directory -Force -Path 'data/postgres','data/redis','data/astrbot',
      'data/siyuan/workspace','data/napcat/qq','data/napcat/config' | Out-Null
    $composeArgs = @('-f', 'deploy/compose.full.yml')
}

if (Get-Command docker -ErrorAction SilentlyContinue) {
    docker compose @composeArgs config --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Docker Compose configuration check failed.' }
} else {
    Write-Warning 'Docker was not found. Install Docker Desktop/Engine before starting.'
}
Write-Host ('Start with: ' + ((@('docker', 'compose') + $composeArgs + @('up', '-d')) -join ' '))
Write-Host 'Console: http://127.0.0.1:8000/console'
