param(
  [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$start = Get-Date

Write-Host "==> Credit Guard local install & offline verification"
Write-Host "    Root: $RepoRoot"
Write-Host "    Scope: Dependency install, build, typecheck, tests, and offline CDK synth (no AWS provisioning or hosted deployment)."

Push-Location $RepoRoot
try {
  if (-not (Test-Path (Join-Path $RepoRoot 'package.json'))) {
    throw "Expected repository root package.json at $RepoRoot"
  }

  Write-Host "==> Installing dependencies..."
  if ($Offline) {
    pnpm install --offline
  } else {
    pnpm install --frozen-lockfile
  }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Write-Host "==> Building workspace and Lambda bundles..."
  pnpm build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Write-Host "==> Typechecking workspace..."
  pnpm typecheck
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Write-Host "==> Running scenario tests..."
  pnpm test
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Write-Host "==> Synthesizing offline CDK templates..."
  pnpm synth:infra | Out-Null
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  node (Join-Path $RepoRoot 'infra/dist/synth-cli.js') --s02 | Out-Null
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  node (Join-Path $RepoRoot 'infra/dist/s02-deploy-app.js') | Out-Null
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  $elapsed = ((Get-Date) - $start).TotalSeconds
  Write-Host ("==> Local install & offline verification completed in {0:N1}s." -f $elapsed)
  Write-Host "    Next (loopback demo only): pnpm start:dashboard"
  Write-Host "    Outside script scope: AWS account provisioning, live Cognito/MFA setup, live S02 deployment, and hosted UI."
} finally {
  Pop-Location
}
