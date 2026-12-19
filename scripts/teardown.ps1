param(
  [switch]$DestroyAwsStack,
  [switch]$ConfirmDestroy,
  [switch]$DryRun,
  [string]$AccountAlias = "winter-fest",
  [Parameter(Mandatory = $false)]
  [string]$ExpectedAwsAccountId,
  [string]$Region = "us-east-1",
  [string]$AwsProfile
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$StackName = "CreditGuardS02ResponseStack-$AccountAlias"
$start = Get-Date

Push-Location $RepoRoot
try {
  if ($DestroyAwsStack) {
    if (-not $ExpectedAwsAccountId -or $ExpectedAwsAccountId -notmatch '^\d{12}$') {
      throw "DestroyAwsStack requires an explicit 12-digit -ExpectedAwsAccountId."
    }

    $awsArgs = @('--region', $Region)
    if ($AwsProfile) {
      $awsArgs += @('--profile', $AwsProfile)
    }

    Write-Host "==> Verifying AWS caller identity for stack '$StackName'..."
    $callerJson = & aws sts get-caller-identity @awsArgs --output json
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to verify AWS caller identity."
    }
    $caller = $callerJson | ConvertFrom-Json
    if ($caller.Account -ne $ExpectedAwsAccountId) {
      throw "Refusing teardown: STS caller account does not match -ExpectedAwsAccountId."
    }

    Write-Host "==> Previewing stack resources and retained data inventory..."
    $resourcesJson = & aws cloudformation list-stack-resources --stack-name $StackName @awsArgs --output json
    if ($LASTEXITCODE -eq 0 -and $resourcesJson) {
      $resources = ($resourcesJson | ConvertFrom-Json).StackResourceSummaries
      Write-Host ("    Found {0} resource(s) in stack '{1}':" -f $resources.Count, $StackName)
      foreach ($r in $resources) {
        Write-Host ("    - {0} ({1}) [{2}]" -f $r.LogicalResourceId, $r.ResourceType, $r.ResourceStatus)
      }
      $retained = $resources | Where-Object { $_.ResourceType -in @('AWS::DynamoDB::Table', 'AWS::Logs::LogGroup', 'AWS::Cognito::UserPool') }
      if ($retained) {
        Write-Host ("    Retained/stateful resource check ({0} item(s)): verify backups before confirming deletion." -f $retained.Count)
      }
    } else {
      Write-Host "    Stack '$StackName' not found or resource preview unavailable."
    }

    if ($DryRun) {
      Write-Host "==> DryRun active: no AWS stack destroyed and no local files deleted."
      return
    }
    if (-not $ConfirmDestroy) {
      throw "Refusing unguarded destructive teardown. Re-run with -ConfirmDestroy after reviewing the resource preview."
    }

    Write-Host "==> Destroying AWS S02 stack '$StackName' in $Region..."
    npx cdk --app "node $RepoRoot\infra\dist\s02-deploy-app.js" destroy `
      -c accountAlias=$AccountAlias `
      -c expectedAwsAccountId=$ExpectedAwsAccountId `
      -c region=$Region `
      --require-approval never
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }

  $cleanTargets = @(
    (Join-Path $RepoRoot 'cdk.out'),
    (Join-Path $RepoRoot 'infra\cdk.out')
  )
  foreach ($dir in $cleanTargets) {
    if (Test-Path $dir) {
      if ($DryRun) {
        Write-Host "[DryRun] Would remove $dir"
      } else {
        Remove-Item -Recurse -Force $dir
        Write-Host "Removed $dir"
      }
    }
  }

  $elapsed = ((Get-Date) - $start).TotalSeconds
  Write-Host ("==> Teardown completed in {0:N1}s." -f $elapsed)
} finally {
  Pop-Location
}
