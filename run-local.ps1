$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = Get-Command node -ErrorAction SilentlyContinue

if (-not $node) {
    Write-Error "Node.js 20 o superiore non trovato. Installa Node.js e riprova."
    exit 1
}

Set-Location -LiteralPath $projectRoot
& $node.Source (Join-Path $projectRoot "local-dev\server.mjs")
