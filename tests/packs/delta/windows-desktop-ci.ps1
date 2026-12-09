# Centrally reviewed Windows build and portable runtime gate for Delta.
# The target provides source only. CI entrypoint and permissions belong to Action Worker.
param(
  [Parameter(Mandatory = $true)]
  [string]$TargetRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

# Measure each required trusted phase without printing commands or target paths.
function Invoke-Checked {
  param([string]$Command, [string[]]$Arguments)
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $timeoutSeconds = switch ($script:stage) {
      'product-policy' { 120 }
      'portable-source-preflight' { 120 }
      'release-build' { 3600 }
      'release-assembly' { 300 }
      'package-closure-regression' { 300 }
      'release-acceptance' { 900 }
      'release-privacy' { 900 }
      'release-archive-extraction' { 300 }
      default { throw 'Unrecognized Delta Windows CI command phase.' }
    }
    & node.exe (Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/delta-windows-phase.ts') $script:stage $timeoutSeconds $Command @Arguments
    if ($LASTEXITCODE -ne 0) {
      # Never echo a child process command line: it may contain credentials.
      throw "Delta Windows CI child process exited with code $LASTEXITCODE."
    }
  }
  finally {
    $watch.Stop()
    Write-Host ("Delta Windows CI timing stage={0} duration_ms={1}" -f $script:stage, $watch.ElapsedMilliseconds)
  }
}

$root = [System.IO.Path]::GetFullPath($TargetRoot)
if (-not (Test-Path -LiteralPath (Join-Path $root '.git'))) {
  throw 'Delta Windows CI requires a pinned, checked-out source root.'
}
if ($env:CI -ne 'true') {
  throw 'Delta Windows CI must run in a trusted CI runner.'
}
if ($env:CENTRAL_CI_AW_ROOT -eq $null -or -not (Test-Path -LiteralPath $env:CENTRAL_CI_AW_ROOT)) {
  throw 'Missing trusted Action Worker root.'
}
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT -or
    [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne
      [System.Runtime.InteropServices.Architecture]::X64) {
  throw 'Delta Windows CI requires a native Windows x64 host.'
}

# The reviewed Delta suite alone selects its isolated pnpm 11 store.
# Other target repositories and their CI entrypoints are unaffected.
if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
  throw 'Missing trusted Windows Runner temporary directory.'
}
$env:pnpm_config_store_dir = Join-Path $env:RUNNER_TEMP 'delta-pnpm-store'

Push-Location -LiteralPath $root
$stage = 'toolchain-preflight'
Write-Host "Delta Windows CI start stage=$stage"
try {
  if ($env:AW_NODE_VERSION -cnotmatch '^\d+\.\d+\.\d+$' -or
      $env:AW_PNPM_VERSION -cnotmatch '^\d+\.\d+\.\d+$') {
    throw 'Missing or invalid centrally resolved runtime versions.'
  }
  $version = (& node.exe -p 'process.versions.node').Trim()
  if ($LASTEXITCODE -ne 0 -or $version -cne $env:AW_NODE_VERSION) {
    throw "Delta Windows CI requires Node $env:AW_NODE_VERSION."
  }
  $pnpmVersion = (& pnpm.cmd --version).Trim()
  if ($LASTEXITCODE -ne 0 -or $pnpmVersion -cne $env:AW_PNPM_VERSION) {
    throw "Delta Windows CI requires pinned pnpm $env:AW_PNPM_VERSION."
  }

  $stage = 'product-policy'
  Write-Host "Delta Windows CI start stage=$stage"
  # Verify product policy without the CI-only pnpm child process path.
  # Frozen install and all builds are executed explicitly below via pnpm.cmd.
  Invoke-Checked 'node.exe' @('scripts/delta-verify.mjs')
  # Load centrally reviewed release pins before the expensive Electron build.
  $stage = 'portable-source-preflight'
  Write-Host "Delta Windows CI start stage=$stage"
  $portablePolicyPath = Join-Path $env:CENTRAL_CI_AW_ROOT 'policies/delta-portable-release.json'
  $portablePolicy = Get-Content -Raw -LiteralPath $portablePolicyPath | ConvertFrom-Json
  $releaseVersion = [string]$portablePolicy.release_version
  if ($portablePolicy.schema_version -ne 1 -or
      $releaseVersion -cnotmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-beta\.[1-9][0-9]*)?$' -or
      [string]$portablePolicy.harness_source -cnotmatch '^[a-f0-9]{40}$') {
    throw 'Invalid central Delta portable release policy.'
  }
  Invoke-Checked 'node.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/delta-portable-preflight.mjs'),
    $root, $portablePolicyPath)
  # Use the same centrally derived release names and assembly contract as the release workflow.
  # The legacy path remains available for branches without a packaging declaration.
  $releaseManifestPath = Join-Path $root '.github/release.manifest.json'
  $releaseManifest = Get-Content -Raw -LiteralPath $releaseManifestPath | ConvertFrom-Json
  $windowsBuilds = @($releaseManifest.builds | Where-Object { $_.target -ceq 'x86_64-pc-windows-msvc' })
  if ($windowsBuilds.Count -ne 1) {
    throw 'Delta Windows CI requires exactly one Windows x64 release build.'
  }
  $packagingDeclaration = $windowsBuilds[0].PSObject.Properties['packaging']
  $usesCentralAssembly = $null -ne $packagingDeclaration -and $null -ne $packagingDeclaration.Value
  $archiveName = 'Delta-win-x64.zip'
  $launcherName = ''
  $executableName = 'Delta.exe'
  $cliName = 'delta.cmd'
  if ($usesCentralAssembly) {
    $packagingTargetJson = ConvertTo-Json -InputObject $packagingDeclaration.Value -Depth 8 -Compress
    $nameLines = @(& node.exe (Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/export-packaging-names.ts') $packagingTargetJson)
    if ($LASTEXITCODE -ne 0) {
      throw 'Central packaging name derivation failed.'
    }
    $centralNames = @{}
    foreach ($line in $nameLines) {
      if ($line -cnotmatch '^AW_PACKAGE_(ARCHIVE|LAUNCHER|EXECUTABLE|CLI|COMMAND)=([A-Za-z0-9][A-Za-z0-9._-]*)  # CI must build exactly the same archive that the release worker builds.
  # No pre-built Electron output, alternate package command or reuse flags.
  $stage = 'release-build'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $releaseOutput = Join-Path $runnerTemp ("delta-release-ci-" + [guid]::NewGuid().ToString('N'))
  $portableOutput = Join-Path $releaseOutput 'extracted'
  New-Item -ItemType Directory -Force -Path $releaseOutput, $portableOutput | Out-Null
  Invoke-Checked 'pwsh.exe' @('-NoProfile', '-File', (Join-Path $root 'apps/desktop/scripts/build-delta-release.ps1'),
    '-Target', 'x86_64-pc-windows-msvc', '-Version', $releaseVersion, '-OutputDir', $releaseOutput)
  if ($usesCentralAssembly) {
    $stage = 'release-assembly'
    Write-Host "Delta Windows CI start stage=$stage"
    Invoke-Checked 'node.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/assemble-release-output.ts'),
      $releaseOutput, $packagingTargetJson)
  }
  # Optional bounded numeric diagnostics, never a substitute for acceptance.
  try {
    & node.exe (Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/delta-package-timings.ts') $root 2>$null
  }
  catch { }
  $stage = 'package-closure-regression'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'pnpm.cmd' @('exec', 'vitest', 'run', 'apps/desktop/tests/prepare-package-set.spec.ts')
  Invoke-Checked 'node.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'tests/packs/delta/product-integration/run-lsp-tests.mjs'),
    $root, $env:CENTRAL_CI_BASE_SHA)
  $stage = 'release-acceptance'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'node.exe' @((Join-Path $root 'apps/desktop/scripts/verify-delta-release.mjs'),
    '--target', 'x86_64-pc-windows-msvc', '--version', $releaseVersion, '--output-dir', $releaseOutput)
  $stage = 'release-privacy'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'python.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/artifact-privacy-scan.py'),
    $releaseOutput, (Join-Path $env:CENTRAL_CI_AW_ROOT 'policies/security.json'), '--diagnostics')
  $stage = 'release-archive-extraction'
  Write-Host "Delta Windows CI start stage=$stage"
  $sevenZip = Join-Path $env:ProgramFiles '7-Zip/7z.exe'
  $archive = Join-Path $releaseOutput $archiveName
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
    throw 'Delta Windows CI did not produce a release archive.'
  }
  Invoke-Checked $sevenZip @('x', '-y', "-o$portableOutput", $archive)

  $stage = 'portable-output-layout'
  Write-Host "Delta Windows CI start stage=$stage"
  $children = @(Get-ChildItem -LiteralPath $portableOutput -Force | Select-Object -ExpandProperty Name | Sort-Object -CaseSensitive)
  $expectedChildren = if ($usesCentralAssembly) {
    @('App', 'Data', 'Other', $launcherName)
  } else {
    @('App', 'Data', 'Other')
  }
  if (($children -join ',') -cne (($expectedChildren | Sort-Object -CaseSensitive) -join ',')) {
    throw 'DELTA_PORTABLE_LAYOUT_ROOT_ENTRIES'
  }
  $requiredPaths = @(
    "App/$executableName", "App/$cliName", 'App/resources/app.asar',
    'Other/README.md', 'Other/VERSION.json', 'Other/LICENSE',
    'Other/DEEPSEEK-HARNESS-MIT.txt', 'Other/THIRD_PARTY_NOTICES.md', 'Other/SHA256SUMS.txt'
  )
  if ($usesCentralAssembly) {
    $requiredPaths += $launcherName
    if (@(Get-ChildItem -LiteralPath (Join-Path $portableOutput 'Data') -Force).Count -ne 0) {
      throw 'DELTA_PORTABLE_DATA_NOT_EMPTY'
    }
  } else {
    $requiredPaths += @('Data/UserData', 'Data/Session', 'Data/Logs', 'Data/Temp', 'Data/Home')
  }
  foreach ($relative in $requiredPaths) {
    $path = Join-Path $portableOutput ($relative -replace '/', [System.IO.Path]::DirectorySeparatorChar)
    if (-not (Test-Path -LiteralPath $path)) { throw 'DELTA_PORTABLE_REQUIRED_PATH_MISSING' }
  }
  $versionRecord = Get-Content -Raw -LiteralPath (Join-Path $portableOutput 'Other/VERSION.json') | ConvertFrom-Json
  if ($versionRecord.product -cne 'Delta' -or $versionRecord.version -cne $releaseVersion -or $versionRecord.platform -cne 'win32-x64' -or
      $versionRecord.harnessSource -cne $portablePolicy.harness_source) {
    throw 'DELTA_PORTABLE_VERSION_RECORD_MISMATCH'
  }

  $stage = 'portable-checksum-verification'
  Write-Host "Delta Windows CI start stage=$stage"
  $sumPath = Join-Path $portableOutput 'Other/SHA256SUMS.txt'
  $sumLines = @(Get-Content -LiteralPath $sumPath)
  if ($sumLines.Count -lt 10) { throw 'Delta portable checksum manifest is unexpectedly small.' }
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $portablePrefix = $portableOutput.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  foreach ($line in $sumLines) {
    if ($line -cnotmatch '^([0-9a-f]{64})  (.+)  Write-Host 'Delta Windows CI unsigned build and App/Data/Other staging completed.'

  # Relocate the verified package without retaining its original path.
  # Redirect application data away from the runner account's normal profile.
  $stage = 'portable-relocation'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $isolated = [System.IO.Path]::GetFullPath((Join-Path $runnerTemp ("delta-windows-portable-" + [guid]::NewGuid().ToString('N'))))
  $runnerTempPrefix = $runnerTemp.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $isolated.StartsWith($runnerTempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Delta Windows CI relocation path escaped the runner temporary directory.'
  }
  $relocated = Join-Path $isolated 'relocated'
  $appdata = Join-Path $isolated 'appdata'
  $localdata = Join-Path $isolated 'localdata'
  New-Item -ItemType Directory -Force -Path $isolated, $appdata, $localdata | Out-Null
  $relocationWatch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    [System.IO.Directory]::Move($portableOutput, $relocated)
    if (Test-Path -LiteralPath $portableOutput) {
      throw 'Portable relocation left the original package path available.'
    }
  }
  finally {
    $relocationWatch.Stop()
    Write-Host ("Delta Windows CI timing stage=portable-relocation duration_ms={0}" -f $relocationWatch.ElapsedMilliseconds)
  }
  $exe = if ($usesCentralAssembly) { Join-Path $relocated $launcherName } else { Join-Path $relocated 'App/Delta.exe' }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw 'Portable relocation lost Delta.exe.'
  }

  $priorAppData = $env:APPDATA
  $priorLocalData = $env:LOCALAPPDATA
  try {
    $env:APPDATA = $appdata
    $env:LOCALAPPDATA = $localdata
    $env:DELTA_PORTABLE_ROOT = $relocated
    $env:DSH_HOME = Join-Path $relocated 'Data/Home'
    $env:DSH_DESKTOP_USER_DATA_DIR = Join-Path $relocated 'Data/UserData'
    $stage = 'relocated-executable-startup'
    Write-Host "Delta Windows CI start stage=$stage"
    $startupWatch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
      $process = Start-Process -FilePath $exe -ArgumentList '--version' -PassThru -WindowStyle Hidden
      if (-not $process.WaitForExit(30000)) {
        $process.Kill()
        throw 'Relocated Delta.exe did not exit its version smoke within 30 seconds.'
      }
      if ($process.ExitCode -ne 0) {
        throw "Relocated Delta.exe failed its startup probe (exit $($process.ExitCode))."
      }
    }
    finally {
      $startupWatch.Stop()
      Write-Host ("Delta Windows CI timing stage=relocated-executable-startup duration_ms={0}" -f $startupWatch.ElapsedMilliseconds)
    }
  }
  finally {
    $env:APPDATA = $priorAppData
    $env:LOCALAPPDATA = $priorLocalData
    Remove-Item Env:DELTA_PORTABLE_ROOT -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_DESKTOP_USER_DATA_DIR -ErrorAction SilentlyContinue
  }
  Write-Host 'Delta Windows unsigned portable build and isolated runtime smoke passed.'
}
catch {
  # Emit only stable allowlisted codes; never expose paths, command arguments or credentials.
  $failureCode = [regex]::Match([string]$_.Exception.Message, '\ADELTA_[A-Z0-9_]+\z')
  if ($failureCode.Success) { Write-Host "Delta Windows CI failure_code=$($failureCode.Value)" }
  Write-Host "Delta Windows CI failed at stage: $stage"
  throw
}
finally {
  Pop-Location
  if ((Get-Variable isolated -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $isolated)) {
    Remove-Item -LiteralPath $isolated -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ((Get-Variable releaseOutput -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $releaseOutput)) {
    Remove-Item -LiteralPath $releaseOutput -Recurse -Force -ErrorAction SilentlyContinue
  }
}
) {
        throw 'Invalid central packaging name output.'
      }
      $key = $Matches[1]
      if ($centralNames.ContainsKey($key)) {
        throw 'Duplicate central packaging name.'
      }
      $centralNames[$key] = $Matches[2]
      [Environment]::SetEnvironmentVariable("AW_PACKAGE_$key", $Matches[2])
    }
    if ($centralNames.Count -ne 5) {
      throw 'Incomplete central packaging name output.'
    }
    $archiveName = $centralNames['ARCHIVE']
    $launcherName = $centralNames['LAUNCHER']
    $executableName = $centralNames['EXECUTABLE']
    $cliName = $centralNames['CLI']
  }
  # CI must build exactly the same archive that the release worker builds.
  # No pre-built Electron output, alternate package command or reuse flags.
  $stage = 'release-build'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $releaseOutput = Join-Path $runnerTemp ("delta-release-ci-" + [guid]::NewGuid().ToString('N'))
  $portableOutput = Join-Path $releaseOutput 'extracted'
  New-Item -ItemType Directory -Force -Path $releaseOutput, $portableOutput | Out-Null
  Invoke-Checked 'pwsh.exe' @('-NoProfile', '-File', (Join-Path $root 'apps/desktop/scripts/build-delta-release.ps1'),
    '-Target', 'x86_64-pc-windows-msvc', '-Version', $releaseVersion, '-OutputDir', $releaseOutput)
  # Optional bounded numeric diagnostics, never a substitute for acceptance.
  try {
    & node.exe (Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/delta-package-timings.ts') $root 2>$null
  }
  catch { }
  $stage = 'package-closure-regression'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'pnpm.cmd' @('exec', 'vitest', 'run', 'apps/desktop/tests/prepare-package-set.spec.ts')
  Invoke-Checked 'node.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'tests/packs/delta/product-integration/run-lsp-tests.mjs'),
    $root, $env:CENTRAL_CI_BASE_SHA)
  $stage = 'release-acceptance'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'node.exe' @((Join-Path $root 'apps/desktop/scripts/verify-delta-release.mjs'),
    '--target', 'x86_64-pc-windows-msvc', '--version', $releaseVersion, '--output-dir', $releaseOutput)
  $stage = 'release-privacy'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'python.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/artifact-privacy-scan.py'),
    $releaseOutput, (Join-Path $env:CENTRAL_CI_AW_ROOT 'policies/security.json'), '--diagnostics')
  $stage = 'release-archive-extraction'
  Write-Host "Delta Windows CI start stage=$stage"
  $sevenZip = Join-Path $env:ProgramFiles '7-Zip/7z.exe'
  $archive = Join-Path $releaseOutput 'Delta-win-x64.zip'
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
    throw 'Delta Windows CI did not produce a release archive.'
  }
  Invoke-Checked $sevenZip @('x', '-y', "-o$portableOutput", $archive)

  $stage = 'portable-output-layout'
  Write-Host "Delta Windows CI start stage=$stage"
  $children = @(Get-ChildItem -LiteralPath $portableOutput -Force | Select-Object -ExpandProperty Name | Sort-Object -CaseSensitive)
  if (($children -join ',') -cne 'App,Data,Other') {
    throw 'DELTA_PORTABLE_LAYOUT_ROOT_ENTRIES'
  }
  foreach ($relative in @(
    'App/Delta.exe', 'App/delta.cmd', 'App/resources/app.asar',
    'Data/UserData', 'Data/Session', 'Data/Logs', 'Data/Temp', 'Data/Home',
    'Other/README.md', 'Other/VERSION.json', 'Other/LICENSE',
    'Other/DEEPSEEK-HARNESS-MIT.txt', 'Other/THIRD_PARTY_NOTICES.md', 'Other/SHA256SUMS.txt'
  )) {
    $path = Join-Path $portableOutput ($relative -replace '/', [System.IO.Path]::DirectorySeparatorChar)
    if (-not (Test-Path -LiteralPath $path)) { throw 'DELTA_PORTABLE_REQUIRED_PATH_MISSING' }
  }
  $versionRecord = Get-Content -Raw -LiteralPath (Join-Path $portableOutput 'Other/VERSION.json') | ConvertFrom-Json
  if ($versionRecord.product -cne 'Delta' -or $versionRecord.version -cne $releaseVersion -or $versionRecord.platform -cne 'win32-x64' -or
      $versionRecord.harnessSource -cne $portablePolicy.harness_source) {
    throw 'DELTA_PORTABLE_VERSION_RECORD_MISMATCH'
  }

  $stage = 'portable-checksum-verification'
  Write-Host "Delta Windows CI start stage=$stage"
  $sumPath = Join-Path $portableOutput 'Other/SHA256SUMS.txt'
  $sumLines = @(Get-Content -LiteralPath $sumPath)
  if ($sumLines.Count -lt 10) { throw 'Delta portable checksum manifest is unexpectedly small.' }
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $portablePrefix = $portableOutput.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  foreach ($line in $sumLines) {
    if ($line -cnotmatch '^([0-9a-f]{64})  (App|Other)[\\/](.+)$') {
      throw 'Delta portable checksum manifest contains an invalid entry.'
    }
    $expected = $Matches[1]
    $relative = $Matches[2] + [System.IO.Path]::DirectorySeparatorChar + ($Matches[3] -replace '[\\/]', [System.IO.Path]::DirectorySeparatorChar)
    if (-not $seen.Add($relative)) { throw 'Delta portable checksum manifest contains a duplicate path.' }
    $path = [System.IO.Path]::GetFullPath((Join-Path $portableOutput $relative))
    if (-not $path.StartsWith($portablePrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
        -not (Test-Path -LiteralPath $path -PathType Leaf)) {
      throw 'Delta portable checksum entry escapes the package or names a missing file.'
    }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) {
      throw 'Delta portable checksum verification failed.'
    }
  }
  if (-not $seen.Contains(('App' + [System.IO.Path]::DirectorySeparatorChar + 'Delta.exe')) -or
      -not $seen.Contains(('Other' + [System.IO.Path]::DirectorySeparatorChar + 'THIRD_PARTY_NOTICES.md'))) {
    throw 'Delta portable checksum manifest omits required product files.'
  }
  Write-Host 'Delta Windows CI unsigned build and App/Data/Other staging completed.'

  # Relocate the verified package without retaining its original path.
  # Redirect application data away from the runner account's normal profile.
  $stage = 'portable-relocation'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $isolated = [System.IO.Path]::GetFullPath((Join-Path $runnerTemp ("delta-windows-portable-" + [guid]::NewGuid().ToString('N'))))
  $runnerTempPrefix = $runnerTemp.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $isolated.StartsWith($runnerTempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Delta Windows CI relocation path escaped the runner temporary directory.'
  }
  $relocated = Join-Path $isolated 'relocated'
  $appdata = Join-Path $isolated 'appdata'
  $localdata = Join-Path $isolated 'localdata'
  New-Item -ItemType Directory -Force -Path $isolated, $appdata, $localdata | Out-Null
  $relocationWatch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    [System.IO.Directory]::Move($portableOutput, $relocated)
    if (Test-Path -LiteralPath $portableOutput) {
      throw 'Portable relocation left the original package path available.'
    }
  }
  finally {
    $relocationWatch.Stop()
    Write-Host ("Delta Windows CI timing stage=portable-relocation duration_ms={0}" -f $relocationWatch.ElapsedMilliseconds)
  }
  $exe = Join-Path $relocated 'App/Delta.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw 'Portable relocation lost Delta.exe.'
  }

  $priorAppData = $env:APPDATA
  $priorLocalData = $env:LOCALAPPDATA
  try {
    $env:APPDATA = $appdata
    $env:LOCALAPPDATA = $localdata
    $env:DELTA_PORTABLE_ROOT = $relocated
    $env:DSH_HOME = Join-Path $relocated 'Data/Home'
    $env:DSH_DESKTOP_USER_DATA_DIR = Join-Path $relocated 'Data/UserData'
    $stage = 'relocated-executable-startup'
    Write-Host "Delta Windows CI start stage=$stage"
    $startupWatch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
      $process = Start-Process -FilePath $exe -ArgumentList '--version' -PassThru -WindowStyle Hidden
      if (-not $process.WaitForExit(30000)) {
        $process.Kill()
        throw 'Relocated Delta.exe did not exit its version smoke within 30 seconds.'
      }
      if ($process.ExitCode -ne 0) {
        throw "Relocated Delta.exe failed its startup probe (exit $($process.ExitCode))."
      }
    }
    finally {
      $startupWatch.Stop()
      Write-Host ("Delta Windows CI timing stage=relocated-executable-startup duration_ms={0}" -f $startupWatch.ElapsedMilliseconds)
    }
  }
  finally {
    $env:APPDATA = $priorAppData
    $env:LOCALAPPDATA = $priorLocalData
    Remove-Item Env:DELTA_PORTABLE_ROOT -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_DESKTOP_USER_DATA_DIR -ErrorAction SilentlyContinue
  }
  Write-Host 'Delta Windows unsigned portable build and isolated runtime smoke passed.'
}
catch {
  # Emit only stable allowlisted codes; never expose paths, command arguments or credentials.
  $failureCode = [regex]::Match([string]$_.Exception.Message, '\ADELTA_[A-Z0-9_]+\z')
  if ($failureCode.Success) { Write-Host "Delta Windows CI failure_code=$($failureCode.Value)" }
  Write-Host "Delta Windows CI failed at stage: $stage"
  throw
}
finally {
  Pop-Location
  if ((Get-Variable isolated -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $isolated)) {
    Remove-Item -LiteralPath $isolated -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ((Get-Variable releaseOutput -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $releaseOutput)) {
    Remove-Item -LiteralPath $releaseOutput -Recurse -Force -ErrorAction SilentlyContinue
  }
}
) {
      throw 'Delta portable checksum manifest contains an invalid entry.'
    }
    $expected = $Matches[1]
    $member = $Matches[2] -replace '\\', '/'
    $isRootLauncher = $usesCentralAssembly -and $member -ceq $launcherName
    if (-not $isRootLauncher -and $member -cnotmatch '^(App|Other)/[^/].*  Write-Host 'Delta Windows CI unsigned build and App/Data/Other staging completed.'

  # Relocate the verified package without retaining its original path.
  # Redirect application data away from the runner account's normal profile.
  $stage = 'portable-relocation'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $isolated = [System.IO.Path]::GetFullPath((Join-Path $runnerTemp ("delta-windows-portable-" + [guid]::NewGuid().ToString('N'))))
  $runnerTempPrefix = $runnerTemp.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $isolated.StartsWith($runnerTempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Delta Windows CI relocation path escaped the runner temporary directory.'
  }
  $relocated = Join-Path $isolated 'relocated'
  $appdata = Join-Path $isolated 'appdata'
  $localdata = Join-Path $isolated 'localdata'
  New-Item -ItemType Directory -Force -Path $isolated, $appdata, $localdata | Out-Null
  $relocationWatch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    [System.IO.Directory]::Move($portableOutput, $relocated)
    if (Test-Path -LiteralPath $portableOutput) {
      throw 'Portable relocation left the original package path available.'
    }
  }
  finally {
    $relocationWatch.Stop()
    Write-Host ("Delta Windows CI timing stage=portable-relocation duration_ms={0}" -f $relocationWatch.ElapsedMilliseconds)
  }
  $exe = Join-Path $relocated 'App/Delta.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw 'Portable relocation lost Delta.exe.'
  }

  $priorAppData = $env:APPDATA
  $priorLocalData = $env:LOCALAPPDATA
  try {
    $env:APPDATA = $appdata
    $env:LOCALAPPDATA = $localdata
    $env:DELTA_PORTABLE_ROOT = $relocated
    $env:DSH_HOME = Join-Path $relocated 'Data/Home'
    $env:DSH_DESKTOP_USER_DATA_DIR = Join-Path $relocated 'Data/UserData'
    $stage = 'relocated-executable-startup'
    Write-Host "Delta Windows CI start stage=$stage"
    $startupWatch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
      $process = Start-Process -FilePath $exe -ArgumentList '--version' -PassThru -WindowStyle Hidden
      if (-not $process.WaitForExit(30000)) {
        $process.Kill()
        throw 'Relocated Delta.exe did not exit its version smoke within 30 seconds.'
      }
      if ($process.ExitCode -ne 0) {
        throw "Relocated Delta.exe failed its startup probe (exit $($process.ExitCode))."
      }
    }
    finally {
      $startupWatch.Stop()
      Write-Host ("Delta Windows CI timing stage=relocated-executable-startup duration_ms={0}" -f $startupWatch.ElapsedMilliseconds)
    }
  }
  finally {
    $env:APPDATA = $priorAppData
    $env:LOCALAPPDATA = $priorLocalData
    Remove-Item Env:DELTA_PORTABLE_ROOT -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_DESKTOP_USER_DATA_DIR -ErrorAction SilentlyContinue
  }
  Write-Host 'Delta Windows unsigned portable build and isolated runtime smoke passed.'
}
catch {
  # Emit only stable allowlisted codes; never expose paths, command arguments or credentials.
  $failureCode = [regex]::Match([string]$_.Exception.Message, '\ADELTA_[A-Z0-9_]+\z')
  if ($failureCode.Success) { Write-Host "Delta Windows CI failure_code=$($failureCode.Value)" }
  Write-Host "Delta Windows CI failed at stage: $stage"
  throw
}
finally {
  Pop-Location
  if ((Get-Variable isolated -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $isolated)) {
    Remove-Item -LiteralPath $isolated -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ((Get-Variable releaseOutput -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $releaseOutput)) {
    Remove-Item -LiteralPath $releaseOutput -Recurse -Force -ErrorAction SilentlyContinue
  }
}
) {
        throw 'Invalid central packaging name output.'
      }
      $key = $Matches[1]
      if ($centralNames.ContainsKey($key)) {
        throw 'Duplicate central packaging name.'
      }
      $centralNames[$key] = $Matches[2]
      [Environment]::SetEnvironmentVariable("AW_PACKAGE_$key", $Matches[2])
    }
    if ($centralNames.Count -ne 5) {
      throw 'Incomplete central packaging name output.'
    }
    $archiveName = $centralNames['ARCHIVE']
    $launcherName = $centralNames['LAUNCHER']
    $executableName = $centralNames['EXECUTABLE']
    $cliName = $centralNames['CLI']
  }
  # CI must build exactly the same archive that the release worker builds.
  # No pre-built Electron output, alternate package command or reuse flags.
  $stage = 'release-build'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $releaseOutput = Join-Path $runnerTemp ("delta-release-ci-" + [guid]::NewGuid().ToString('N'))
  $portableOutput = Join-Path $releaseOutput 'extracted'
  New-Item -ItemType Directory -Force -Path $releaseOutput, $portableOutput | Out-Null
  Invoke-Checked 'pwsh.exe' @('-NoProfile', '-File', (Join-Path $root 'apps/desktop/scripts/build-delta-release.ps1'),
    '-Target', 'x86_64-pc-windows-msvc', '-Version', $releaseVersion, '-OutputDir', $releaseOutput)
  # Optional bounded numeric diagnostics, never a substitute for acceptance.
  try {
    & node.exe (Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/delta-package-timings.ts') $root 2>$null
  }
  catch { }
  $stage = 'package-closure-regression'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'pnpm.cmd' @('exec', 'vitest', 'run', 'apps/desktop/tests/prepare-package-set.spec.ts')
  Invoke-Checked 'node.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'tests/packs/delta/product-integration/run-lsp-tests.mjs'),
    $root, $env:CENTRAL_CI_BASE_SHA)
  $stage = 'release-acceptance'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'node.exe' @((Join-Path $root 'apps/desktop/scripts/verify-delta-release.mjs'),
    '--target', 'x86_64-pc-windows-msvc', '--version', $releaseVersion, '--output-dir', $releaseOutput)
  $stage = 'release-privacy'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'python.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/artifact-privacy-scan.py'),
    $releaseOutput, (Join-Path $env:CENTRAL_CI_AW_ROOT 'policies/security.json'), '--diagnostics')
  $stage = 'release-archive-extraction'
  Write-Host "Delta Windows CI start stage=$stage"
  $sevenZip = Join-Path $env:ProgramFiles '7-Zip/7z.exe'
  $archive = Join-Path $releaseOutput 'Delta-win-x64.zip'
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
    throw 'Delta Windows CI did not produce a release archive.'
  }
  Invoke-Checked $sevenZip @('x', '-y', "-o$portableOutput", $archive)

  $stage = 'portable-output-layout'
  Write-Host "Delta Windows CI start stage=$stage"
  $children = @(Get-ChildItem -LiteralPath $portableOutput -Force | Select-Object -ExpandProperty Name | Sort-Object -CaseSensitive)
  if (($children -join ',') -cne 'App,Data,Other') {
    throw 'DELTA_PORTABLE_LAYOUT_ROOT_ENTRIES'
  }
  foreach ($relative in @(
    'App/Delta.exe', 'App/delta.cmd', 'App/resources/app.asar',
    'Data/UserData', 'Data/Session', 'Data/Logs', 'Data/Temp', 'Data/Home',
    'Other/README.md', 'Other/VERSION.json', 'Other/LICENSE',
    'Other/DEEPSEEK-HARNESS-MIT.txt', 'Other/THIRD_PARTY_NOTICES.md', 'Other/SHA256SUMS.txt'
  )) {
    $path = Join-Path $portableOutput ($relative -replace '/', [System.IO.Path]::DirectorySeparatorChar)
    if (-not (Test-Path -LiteralPath $path)) { throw 'DELTA_PORTABLE_REQUIRED_PATH_MISSING' }
  }
  $versionRecord = Get-Content -Raw -LiteralPath (Join-Path $portableOutput 'Other/VERSION.json') | ConvertFrom-Json
  if ($versionRecord.product -cne 'Delta' -or $versionRecord.version -cne $releaseVersion -or $versionRecord.platform -cne 'win32-x64' -or
      $versionRecord.harnessSource -cne $portablePolicy.harness_source) {
    throw 'DELTA_PORTABLE_VERSION_RECORD_MISMATCH'
  }

  $stage = 'portable-checksum-verification'
  Write-Host "Delta Windows CI start stage=$stage"
  $sumPath = Join-Path $portableOutput 'Other/SHA256SUMS.txt'
  $sumLines = @(Get-Content -LiteralPath $sumPath)
  if ($sumLines.Count -lt 10) { throw 'Delta portable checksum manifest is unexpectedly small.' }
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $portablePrefix = $portableOutput.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  foreach ($line in $sumLines) {
    if ($line -cnotmatch '^([0-9a-f]{64})  (App|Other)[\\/](.+)$') {
      throw 'Delta portable checksum manifest contains an invalid entry.'
    }
    $expected = $Matches[1]
    $relative = $Matches[2] + [System.IO.Path]::DirectorySeparatorChar + ($Matches[3] -replace '[\\/]', [System.IO.Path]::DirectorySeparatorChar)
    if (-not $seen.Add($relative)) { throw 'Delta portable checksum manifest contains a duplicate path.' }
    $path = [System.IO.Path]::GetFullPath((Join-Path $portableOutput $relative))
    if (-not $path.StartsWith($portablePrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
        -not (Test-Path -LiteralPath $path -PathType Leaf)) {
      throw 'Delta portable checksum entry escapes the package or names a missing file.'
    }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) {
      throw 'Delta portable checksum verification failed.'
    }
  }
  if (-not $seen.Contains(('App' + [System.IO.Path]::DirectorySeparatorChar + 'Delta.exe')) -or
      -not $seen.Contains(('Other' + [System.IO.Path]::DirectorySeparatorChar + 'THIRD_PARTY_NOTICES.md'))) {
    throw 'Delta portable checksum manifest omits required product files.'
  }
  Write-Host 'Delta Windows CI unsigned build and App/Data/Other staging completed.'

  # Relocate the verified package without retaining its original path.
  # Redirect application data away from the runner account's normal profile.
  $stage = 'portable-relocation'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $isolated = [System.IO.Path]::GetFullPath((Join-Path $runnerTemp ("delta-windows-portable-" + [guid]::NewGuid().ToString('N'))))
  $runnerTempPrefix = $runnerTemp.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $isolated.StartsWith($runnerTempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Delta Windows CI relocation path escaped the runner temporary directory.'
  }
  $relocated = Join-Path $isolated 'relocated'
  $appdata = Join-Path $isolated 'appdata'
  $localdata = Join-Path $isolated 'localdata'
  New-Item -ItemType Directory -Force -Path $isolated, $appdata, $localdata | Out-Null
  $relocationWatch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    [System.IO.Directory]::Move($portableOutput, $relocated)
    if (Test-Path -LiteralPath $portableOutput) {
      throw 'Portable relocation left the original package path available.'
    }
  }
  finally {
    $relocationWatch.Stop()
    Write-Host ("Delta Windows CI timing stage=portable-relocation duration_ms={0}" -f $relocationWatch.ElapsedMilliseconds)
  }
  $exe = Join-Path $relocated 'App/Delta.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw 'Portable relocation lost Delta.exe.'
  }

  $priorAppData = $env:APPDATA
  $priorLocalData = $env:LOCALAPPDATA
  try {
    $env:APPDATA = $appdata
    $env:LOCALAPPDATA = $localdata
    $env:DELTA_PORTABLE_ROOT = $relocated
    $env:DSH_HOME = Join-Path $relocated 'Data/Home'
    $env:DSH_DESKTOP_USER_DATA_DIR = Join-Path $relocated 'Data/UserData'
    $stage = 'relocated-executable-startup'
    Write-Host "Delta Windows CI start stage=$stage"
    $startupWatch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
      $process = Start-Process -FilePath $exe -ArgumentList '--version' -PassThru -WindowStyle Hidden
      if (-not $process.WaitForExit(30000)) {
        $process.Kill()
        throw 'Relocated Delta.exe did not exit its version smoke within 30 seconds.'
      }
      if ($process.ExitCode -ne 0) {
        throw "Relocated Delta.exe failed its startup probe (exit $($process.ExitCode))."
      }
    }
    finally {
      $startupWatch.Stop()
      Write-Host ("Delta Windows CI timing stage=relocated-executable-startup duration_ms={0}" -f $startupWatch.ElapsedMilliseconds)
    }
  }
  finally {
    $env:APPDATA = $priorAppData
    $env:LOCALAPPDATA = $priorLocalData
    Remove-Item Env:DELTA_PORTABLE_ROOT -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_DESKTOP_USER_DATA_DIR -ErrorAction SilentlyContinue
  }
  Write-Host 'Delta Windows unsigned portable build and isolated runtime smoke passed.'
}
catch {
  # Emit only stable allowlisted codes; never expose paths, command arguments or credentials.
  $failureCode = [regex]::Match([string]$_.Exception.Message, '\ADELTA_[A-Z0-9_]+\z')
  if ($failureCode.Success) { Write-Host "Delta Windows CI failure_code=$($failureCode.Value)" }
  Write-Host "Delta Windows CI failed at stage: $stage"
  throw
}
finally {
  Pop-Location
  if ((Get-Variable isolated -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $isolated)) {
    Remove-Item -LiteralPath $isolated -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ((Get-Variable releaseOutput -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $releaseOutput)) {
    Remove-Item -LiteralPath $releaseOutput -Recurse -Force -ErrorAction SilentlyContinue
  }
}
) {
      throw 'Delta portable checksum manifest contains an unexpected entry.'
    }
    $relative = $member -replace '/', [System.IO.Path]::DirectorySeparatorChar
    if (-not $seen.Add($relative)) { throw 'Delta portable checksum manifest contains a duplicate path.' }
    $path = [System.IO.Path]::GetFullPath((Join-Path $portableOutput $relative))
    if (-not $path.StartsWith($portablePrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
        -not (Test-Path -LiteralPath $path -PathType Leaf)) {
      throw 'Delta portable checksum entry escapes the package or names a missing file.'
    }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) {
      throw 'Delta portable checksum verification failed.'
    }
  }
  $requiredChecksums = @(
    "App/$executableName", 'Other/THIRD_PARTY_NOTICES.md'
  )
  if ($usesCentralAssembly) {
    $requiredChecksums += $launcherName
  }
  foreach ($required in $requiredChecksums) {
    $memberPath = $required -replace '/', [System.IO.Path]::DirectorySeparatorChar
    if (-not $seen.Contains($memberPath)) {
      throw 'Delta portable checksum manifest omits required product files.'
    }
  }
  if ($usesCentralAssembly) {
    foreach ($name in @('UserData', 'Session', 'Logs', 'Temp', 'Home')) {
      New-Item -ItemType Directory -Force -Path (Join-Path $portableOutput "Data/$name") | Out-Null
    }
  }
  Write-Host 'Delta Windows CI unsigned build and App/Data/Other staging completed.'

  # Relocate the verified package without retaining its original path.
  # Redirect application data away from the runner account's normal profile.
  $stage = 'portable-relocation'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $isolated = [System.IO.Path]::GetFullPath((Join-Path $runnerTemp ("delta-windows-portable-" + [guid]::NewGuid().ToString('N'))))
  $runnerTempPrefix = $runnerTemp.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $isolated.StartsWith($runnerTempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Delta Windows CI relocation path escaped the runner temporary directory.'
  }
  $relocated = Join-Path $isolated 'relocated'
  $appdata = Join-Path $isolated 'appdata'
  $localdata = Join-Path $isolated 'localdata'
  New-Item -ItemType Directory -Force -Path $isolated, $appdata, $localdata | Out-Null
  $relocationWatch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    [System.IO.Directory]::Move($portableOutput, $relocated)
    if (Test-Path -LiteralPath $portableOutput) {
      throw 'Portable relocation left the original package path available.'
    }
  }
  finally {
    $relocationWatch.Stop()
    Write-Host ("Delta Windows CI timing stage=portable-relocation duration_ms={0}" -f $relocationWatch.ElapsedMilliseconds)
  }
  $exe = Join-Path $relocated 'App/Delta.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw 'Portable relocation lost Delta.exe.'
  }

  $priorAppData = $env:APPDATA
  $priorLocalData = $env:LOCALAPPDATA
  try {
    $env:APPDATA = $appdata
    $env:LOCALAPPDATA = $localdata
    $env:DELTA_PORTABLE_ROOT = $relocated
    $env:DSH_HOME = Join-Path $relocated 'Data/Home'
    $env:DSH_DESKTOP_USER_DATA_DIR = Join-Path $relocated 'Data/UserData'
    $stage = 'relocated-executable-startup'
    Write-Host "Delta Windows CI start stage=$stage"
    $startupWatch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
      $process = Start-Process -FilePath $exe -ArgumentList '--version' -PassThru -WindowStyle Hidden
      if (-not $process.WaitForExit(30000)) {
        $process.Kill()
        throw 'Relocated Delta.exe did not exit its version smoke within 30 seconds.'
      }
      if ($process.ExitCode -ne 0) {
        throw "Relocated Delta.exe failed its startup probe (exit $($process.ExitCode))."
      }
    }
    finally {
      $startupWatch.Stop()
      Write-Host ("Delta Windows CI timing stage=relocated-executable-startup duration_ms={0}" -f $startupWatch.ElapsedMilliseconds)
    }
  }
  finally {
    $env:APPDATA = $priorAppData
    $env:LOCALAPPDATA = $priorLocalData
    Remove-Item Env:DELTA_PORTABLE_ROOT -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_DESKTOP_USER_DATA_DIR -ErrorAction SilentlyContinue
  }
  Write-Host 'Delta Windows unsigned portable build and isolated runtime smoke passed.'
}
catch {
  # Emit only stable allowlisted codes; never expose paths, command arguments or credentials.
  $failureCode = [regex]::Match([string]$_.Exception.Message, '\ADELTA_[A-Z0-9_]+\z')
  if ($failureCode.Success) { Write-Host "Delta Windows CI failure_code=$($failureCode.Value)" }
  Write-Host "Delta Windows CI failed at stage: $stage"
  throw
}
finally {
  Pop-Location
  if ((Get-Variable isolated -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $isolated)) {
    Remove-Item -LiteralPath $isolated -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ((Get-Variable releaseOutput -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $releaseOutput)) {
    Remove-Item -LiteralPath $releaseOutput -Recurse -Force -ErrorAction SilentlyContinue
  }
}
) {
        throw 'Invalid central packaging name output.'
      }
      $key = $Matches[1]
      if ($centralNames.ContainsKey($key)) {
        throw 'Duplicate central packaging name.'
      }
      $centralNames[$key] = $Matches[2]
      [Environment]::SetEnvironmentVariable("AW_PACKAGE_$key", $Matches[2])
    }
    if ($centralNames.Count -ne 5) {
      throw 'Incomplete central packaging name output.'
    }
    $archiveName = $centralNames['ARCHIVE']
    $launcherName = $centralNames['LAUNCHER']
    $executableName = $centralNames['EXECUTABLE']
    $cliName = $centralNames['CLI']
  }
  # CI must build exactly the same archive that the release worker builds.
  # No pre-built Electron output, alternate package command or reuse flags.
  $stage = 'release-build'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $releaseOutput = Join-Path $runnerTemp ("delta-release-ci-" + [guid]::NewGuid().ToString('N'))
  $portableOutput = Join-Path $releaseOutput 'extracted'
  New-Item -ItemType Directory -Force -Path $releaseOutput, $portableOutput | Out-Null
  Invoke-Checked 'pwsh.exe' @('-NoProfile', '-File', (Join-Path $root 'apps/desktop/scripts/build-delta-release.ps1'),
    '-Target', 'x86_64-pc-windows-msvc', '-Version', $releaseVersion, '-OutputDir', $releaseOutput)
  # Optional bounded numeric diagnostics, never a substitute for acceptance.
  try {
    & node.exe (Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/delta-package-timings.ts') $root 2>$null
  }
  catch { }
  $stage = 'package-closure-regression'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'pnpm.cmd' @('exec', 'vitest', 'run', 'apps/desktop/tests/prepare-package-set.spec.ts')
  Invoke-Checked 'node.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'tests/packs/delta/product-integration/run-lsp-tests.mjs'),
    $root, $env:CENTRAL_CI_BASE_SHA)
  $stage = 'release-acceptance'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'node.exe' @((Join-Path $root 'apps/desktop/scripts/verify-delta-release.mjs'),
    '--target', 'x86_64-pc-windows-msvc', '--version', $releaseVersion, '--output-dir', $releaseOutput)
  $stage = 'release-privacy'
  Write-Host "Delta Windows CI start stage=$stage"
  Invoke-Checked 'python.exe' @((Join-Path $env:CENTRAL_CI_AW_ROOT 'scripts/artifact-privacy-scan.py'),
    $releaseOutput, (Join-Path $env:CENTRAL_CI_AW_ROOT 'policies/security.json'), '--diagnostics')
  $stage = 'release-archive-extraction'
  Write-Host "Delta Windows CI start stage=$stage"
  $sevenZip = Join-Path $env:ProgramFiles '7-Zip/7z.exe'
  $archive = Join-Path $releaseOutput 'Delta-win-x64.zip'
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
    throw 'Delta Windows CI did not produce a release archive.'
  }
  Invoke-Checked $sevenZip @('x', '-y', "-o$portableOutput", $archive)

  $stage = 'portable-output-layout'
  Write-Host "Delta Windows CI start stage=$stage"
  $children = @(Get-ChildItem -LiteralPath $portableOutput -Force | Select-Object -ExpandProperty Name | Sort-Object -CaseSensitive)
  if (($children -join ',') -cne 'App,Data,Other') {
    throw 'DELTA_PORTABLE_LAYOUT_ROOT_ENTRIES'
  }
  foreach ($relative in @(
    'App/Delta.exe', 'App/delta.cmd', 'App/resources/app.asar',
    'Data/UserData', 'Data/Session', 'Data/Logs', 'Data/Temp', 'Data/Home',
    'Other/README.md', 'Other/VERSION.json', 'Other/LICENSE',
    'Other/DEEPSEEK-HARNESS-MIT.txt', 'Other/THIRD_PARTY_NOTICES.md', 'Other/SHA256SUMS.txt'
  )) {
    $path = Join-Path $portableOutput ($relative -replace '/', [System.IO.Path]::DirectorySeparatorChar)
    if (-not (Test-Path -LiteralPath $path)) { throw 'DELTA_PORTABLE_REQUIRED_PATH_MISSING' }
  }
  $versionRecord = Get-Content -Raw -LiteralPath (Join-Path $portableOutput 'Other/VERSION.json') | ConvertFrom-Json
  if ($versionRecord.product -cne 'Delta' -or $versionRecord.version -cne $releaseVersion -or $versionRecord.platform -cne 'win32-x64' -or
      $versionRecord.harnessSource -cne $portablePolicy.harness_source) {
    throw 'DELTA_PORTABLE_VERSION_RECORD_MISMATCH'
  }

  $stage = 'portable-checksum-verification'
  Write-Host "Delta Windows CI start stage=$stage"
  $sumPath = Join-Path $portableOutput 'Other/SHA256SUMS.txt'
  $sumLines = @(Get-Content -LiteralPath $sumPath)
  if ($sumLines.Count -lt 10) { throw 'Delta portable checksum manifest is unexpectedly small.' }
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $portablePrefix = $portableOutput.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  foreach ($line in $sumLines) {
    if ($line -cnotmatch '^([0-9a-f]{64})  (App|Other)[\\/](.+)$') {
      throw 'Delta portable checksum manifest contains an invalid entry.'
    }
    $expected = $Matches[1]
    $relative = $Matches[2] + [System.IO.Path]::DirectorySeparatorChar + ($Matches[3] -replace '[\\/]', [System.IO.Path]::DirectorySeparatorChar)
    if (-not $seen.Add($relative)) { throw 'Delta portable checksum manifest contains a duplicate path.' }
    $path = [System.IO.Path]::GetFullPath((Join-Path $portableOutput $relative))
    if (-not $path.StartsWith($portablePrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
        -not (Test-Path -LiteralPath $path -PathType Leaf)) {
      throw 'Delta portable checksum entry escapes the package or names a missing file.'
    }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) {
      throw 'Delta portable checksum verification failed.'
    }
  }
  if (-not $seen.Contains(('App' + [System.IO.Path]::DirectorySeparatorChar + 'Delta.exe')) -or
      -not $seen.Contains(('Other' + [System.IO.Path]::DirectorySeparatorChar + 'THIRD_PARTY_NOTICES.md'))) {
    throw 'Delta portable checksum manifest omits required product files.'
  }
  Write-Host 'Delta Windows CI unsigned build and App/Data/Other staging completed.'

  # Relocate the verified package without retaining its original path.
  # Redirect application data away from the runner account's normal profile.
  $stage = 'portable-relocation'
  Write-Host "Delta Windows CI start stage=$stage"
  $runnerTemp = [System.IO.Path]::GetFullPath($env:RUNNER_TEMP)
  $isolated = [System.IO.Path]::GetFullPath((Join-Path $runnerTemp ("delta-windows-portable-" + [guid]::NewGuid().ToString('N'))))
  $runnerTempPrefix = $runnerTemp.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $isolated.StartsWith($runnerTempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Delta Windows CI relocation path escaped the runner temporary directory.'
  }
  $relocated = Join-Path $isolated 'relocated'
  $appdata = Join-Path $isolated 'appdata'
  $localdata = Join-Path $isolated 'localdata'
  New-Item -ItemType Directory -Force -Path $isolated, $appdata, $localdata | Out-Null
  $relocationWatch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    [System.IO.Directory]::Move($portableOutput, $relocated)
    if (Test-Path -LiteralPath $portableOutput) {
      throw 'Portable relocation left the original package path available.'
    }
  }
  finally {
    $relocationWatch.Stop()
    Write-Host ("Delta Windows CI timing stage=portable-relocation duration_ms={0}" -f $relocationWatch.ElapsedMilliseconds)
  }
  $exe = Join-Path $relocated 'App/Delta.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw 'Portable relocation lost Delta.exe.'
  }

  $priorAppData = $env:APPDATA
  $priorLocalData = $env:LOCALAPPDATA
  try {
    $env:APPDATA = $appdata
    $env:LOCALAPPDATA = $localdata
    $env:DELTA_PORTABLE_ROOT = $relocated
    $env:DSH_HOME = Join-Path $relocated 'Data/Home'
    $env:DSH_DESKTOP_USER_DATA_DIR = Join-Path $relocated 'Data/UserData'
    $stage = 'relocated-executable-startup'
    Write-Host "Delta Windows CI start stage=$stage"
    $startupWatch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
      $process = Start-Process -FilePath $exe -ArgumentList '--version' -PassThru -WindowStyle Hidden
      if (-not $process.WaitForExit(30000)) {
        $process.Kill()
        throw 'Relocated Delta.exe did not exit its version smoke within 30 seconds.'
      }
      if ($process.ExitCode -ne 0) {
        throw "Relocated Delta.exe failed its startup probe (exit $($process.ExitCode))."
      }
    }
    finally {
      $startupWatch.Stop()
      Write-Host ("Delta Windows CI timing stage=relocated-executable-startup duration_ms={0}" -f $startupWatch.ElapsedMilliseconds)
    }
  }
  finally {
    $env:APPDATA = $priorAppData
    $env:LOCALAPPDATA = $priorLocalData
    Remove-Item Env:DELTA_PORTABLE_ROOT -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue
    Remove-Item Env:DSH_DESKTOP_USER_DATA_DIR -ErrorAction SilentlyContinue
  }
  Write-Host 'Delta Windows unsigned portable build and isolated runtime smoke passed.'
}
catch {
  # Emit only stable allowlisted codes; never expose paths, command arguments or credentials.
  $failureCode = [regex]::Match([string]$_.Exception.Message, '\ADELTA_[A-Z0-9_]+\z')
  if ($failureCode.Success) { Write-Host "Delta Windows CI failure_code=$($failureCode.Value)" }
  Write-Host "Delta Windows CI failed at stage: $stage"
  throw
}
finally {
  Pop-Location
  if ((Get-Variable isolated -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $isolated)) {
    Remove-Item -LiteralPath $isolated -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ((Get-Variable releaseOutput -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $releaseOutput)) {
    Remove-Item -LiteralPath $releaseOutput -Recurse -Force -ErrorAction SilentlyContinue
  }
}
