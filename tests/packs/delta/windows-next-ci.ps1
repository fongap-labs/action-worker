# Reviewed Windows verification for the Delta Rust/Tauri product tree.
param(
  [Parameter(Mandatory = $true)]
  [string]$TargetRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function Invoke-Checked {
  param([string]$Command, [string[]]$Arguments)
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Delta Windows verification command failed with exit code $LASTEXITCODE."
  }
}

$root = [System.IO.Path]::GetFullPath($TargetRoot)
$control = Join-Path $env:GITHUB_WORKSPACE 'ci-control'
# Root layout: the product is the repository root. Projects layout: projects/delta.
$product = if (Test-Path -LiteralPath (Join-Path $root 'projects/delta')) { Join-Path $root 'projects/delta' } else { $root }
$controlProduct = if (Test-Path -LiteralPath (Join-Path $control 'projects/delta')) { Join-Path $control 'projects/delta' } else { $control }
if ($env:CI -ne 'true' -or -not (Test-Path -LiteralPath (Join-Path $root '.git'))) {
  throw 'Delta Windows verification requires a pinned CI checkout.'
}

$requiresRust = $true
if ($env:CENTRAL_CI_PR_NUMBER -ne '0') {
  $changed = @(git -C $root diff --name-only "$env:CENTRAL_CI_BASE_SHA...$env:CENTRAL_CI_HEAD_SHA")
  if ($LASTEXITCODE -ne 0) { throw 'Unable to determine changed paths.' }
  Push-Location -LiteralPath $controlProduct
  try {
    $selected = @($changed | bash scripts/detect-ci-path.sh)
    if ($LASTEXITCODE -ne 0) { throw 'Trusted path detection failed.' }
    $rustFlags = @($selected | Where-Object { $_ -cmatch '^rust=(true|false)$' })
    if ($rustFlags.Count -ne 1) { throw 'Invalid trusted Rust selection.' }
    $requiresRust = $rustFlags[0] -ceq 'rust=true'
    # Toolchain or native archive pin changes also need native verification.
    if (@($changed | Where-Object {
      $_ -cmatch '^(?:projects/delta/)?(?:rust-toolchain\.toml|scripts/(?:detect-ci-path\.sh|fetch_sherpa_archive\.py))$|^\.github/sherpa-archives\.json$'
    }).Count -gt 0) { $requiresRust = $true }
  }
  finally { Pop-Location }
}

if ($requiresRust) {
  Push-Location -LiteralPath $product
  try {
    # Resolve the toolchain and native library pins from the reviewed control tree.
    $pin = Get-Content -Raw -LiteralPath (Join-Path $controlProduct 'rust-toolchain.toml')
    $match = [regex]::Match($pin, '(?m)^channel\s*=\s*"((?:stable|\d+\.\d+\.\d+))"\s*$')
    if (-not $match.Success) { throw 'Invalid reviewed Rust toolchain.' }
    $channel = $match.Groups[1].Value
    Invoke-Checked 'rustup.exe' @('toolchain', 'install', $channel, '--profile', 'minimal')
    $archive = @(python (Join-Path $controlProduct 'scripts/fetch_sherpa_archive.py'))
    if ($LASTEXITCODE -ne 0 -or $archive.Count -ne 1 -or -not (Test-Path -LiteralPath $archive[0] -PathType Container)) {
      throw 'Verified native archive could not be prepared.'
    }
    $env:SHERPA_ONNX_ARCHIVE_DIR = $archive[0]

    $workspaces = @(
      'crates/delta-core', 'crates/delta-sdk', 'crates/delta-connect',
      'crates/delta-sync', 'crates/delta-stt', 'crates/delta-computer',
      'apps/desktop/src-tauri', 'packaging/portable/launcher'
    )
    foreach ($workspace in $workspaces) {
      $manifest = Join-Path $workspace 'Cargo.toml'
      if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) {
        throw 'Required Delta Rust workspace missing.'
      }
      Write-Host "Delta Windows Rust test: $workspace"
      Invoke-Checked 'cargo.exe' @("+$channel", 'test', '--locked', '--manifest-path', $manifest)
    }
  }
  finally { Pop-Location }
}

# Retain the reviewed Python Windows gate in its own process, including its exit verdict.
$pythonGate = Join-Path $control '.github/scripts/central-ci.ps1'
Invoke-Checked 'pwsh.exe' @('-NoProfile', '-File', $pythonGate, '-TargetRoot', $root)
