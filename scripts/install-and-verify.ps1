param(
  [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$start = Get-Date

Write-Host "==> Installing dependencies..."
if ($Offline) {
  pnpm install --offline
} else {
  pnpm install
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
node infra/dist/s02-deploy-app.js | Out-Null
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$elapsed = ((Get-Date) - $start).TotalSeconds
Write-Host ("==> Credit Guard install & verification completed in {0:N1}s. Run 'pnpm start:dashboard' to launch the operator console." -f $elapsed)
