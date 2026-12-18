param(
  [switch]$DestroyAwsStack,
  [string]$AccountAlias = "winter-fest",
  [string]$ExpectedAwsAccountId = "111122223333",
  [string]$Region = "us-east-1"
)

$ErrorActionPreference = 'Stop'

if ($DestroyAwsStack) {
  Write-Host "==> Destroying AWS S02 stack for $AccountAlias in $Region..."
  npx cdk --app "node infra/dist/s02-deploy-app.js" destroy -c accountAlias=$AccountAlias -c expectedAwsAccountId=$ExpectedAwsAccountId -c region=$Region --force
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

foreach ($dir in @("cdk.out", "infra/cdk.out")) {
  if (Test-Path $dir) {
    Remove-Item -Recurse -Force $dir
    Write-Host "Removed $dir"
  }
}

Write-Host "==> Teardown complete."
