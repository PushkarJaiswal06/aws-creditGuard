param(
    [string] $AwsCli = 'aws',
    [string] $Profile = 'credit-guard-deployer',
    [string] $ModelId = 'amazon.nova-micro-v1:0'
)
$ErrorActionPreference = 'Stop'
$region = 'us-east-1'
function Read-PilotApi {
    param([string[]] $Arguments)
    $result = & $AwsCli @Arguments --profile $Profile --region $region --no-cli-pager --output json 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Unable to verify $($Arguments[0]) $($Arguments[1])" }
    return ($result | ConvertFrom-Json)
}

$identity = Read-PilotApi @('sts','get-caller-identity')
if ($identity.Arn -ne "arn:aws:iam::$($identity.Account):user/credit-guard-pilot-deployer") {
    throw 'Use the dedicated pilot identity'
}
$plan = Read-PilotApi @('freetier','get-account-plan-state')
$limits = Read-PilotApi @('lambda','get-account-settings')
$end = [DateTimeOffset]::UtcNow
$query = 'Id=inv,MetricStat={Metric={Namespace=AWS/Lambda,MetricName=Invocations},Period=300,Stat=Sum}'
$metrics = Read-PilotApi @('cloudwatch','get-metric-data','--metric-data-queries',$query,
    '--start-time',$end.AddMinutes(-15).ToString('o'),'--end-time',$end.ToString('o'))
$model = Read-PilotApi @('bedrock','get-foundation-model-availability','--model-id',$ModelId)
[ordered]@{
    observedAtUtc = $end.ToString('o')
    region = $region
    plan = $plan.accountPlanType
    remainingCredits = $plan.accountPlanRemainingCredits
    expiresAtUtc = if ($plan.accountPlanExpirationDate) {
        ([DateTimeOffset]$plan.accountPlanExpirationDate).UtcDateTime.ToString('o')
    }
    appliedConcurrency = $limits.AccountLimit.ConcurrentExecutions
    unreservedConcurrency = $limits.AccountLimit.UnreservedConcurrentExecutions
    metricQueryStatus = $metrics.MetricDataResults[0].StatusCode
    metricSampleCount = @($metrics.MetricDataResults[0].Values).Count
    modelId = $ModelId
    modelAuthorization = $model.authorizationStatus
} | ConvertTo-Json -Depth 4
