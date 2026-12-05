$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..\mls-wasm')
try {
    wasm-pack build --release --target web --out-dir ..\client\pkg
    if ($LASTEXITCODE -ne 0) { throw "wasm-pack failed with exit code $LASTEXITCODE" }
    Write-Host 'wrote client/pkg/'
} finally {
    Pop-Location
}
