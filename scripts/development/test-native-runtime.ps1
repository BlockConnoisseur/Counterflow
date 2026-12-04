param(
  [string]$PlatformTools = (Join-Path $env:USERPROFILE '.cache\solana\v1.57\platform-tools'),
  [string]$OutputDirectory = ''
)
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (!$OutputDirectory) { $OutputDirectory = Join-Path $projectRoot 'target\sbf-runtime' }
$compiler = Join-Path $PlatformTools 'rust\bin\rustc.exe'
if (!(Test-Path -LiteralPath $compiler)) { throw "Cached SBF compiler not found: $compiler. Supply -PlatformTools for a compatible installed toolchain." }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$resolvedOutput = (Resolve-Path -LiteralPath $OutputDirectory).Path
$previousRustc = $env:RUSTC
$previousSbf = $env:SBF_OUT_DIR
Push-Location $projectRoot
try {
  $env:RUSTC = $compiler
  foreach ($program in @('transfer-hook', 'vault')) {
    cargo-build-sbf --arch v3 --skip-tools-install --no-rustup-override --manifest-path "programs/$program/Cargo.toml" --sbf-out-dir $resolvedOutput --jobs 2 -- --locked
    if ($LASTEXITCODE -ne 0) { throw "SBF build failed for $program." }
  }
  $env:RUSTC = $previousRustc
  $env:SBF_OUT_DIR = $resolvedOutput
  cargo test --manifest-path tests/runtime/Cargo.toml --locked --jobs 2
  if ($LASTEXITCODE -ne 0) { throw 'Native Mollusk tests failed.' }
} finally {
  $env:RUSTC = $previousRustc
  $env:SBF_OUT_DIR = $previousSbf
  Pop-Location
}
