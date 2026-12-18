param(
    [Parameter(Mandatory)] [string] $AwsCli,
    [string] $Profile = 'credit-guard-deployer'
)
$ErrorActionPreference = 'Stop'
$env:AWS_PAGER = ''
$region = 'us-east-1'
$alias = 'pilot'
$stackName = 'CreditGuardReadOnly'
$userName = 'credit-guard-pilot-deployer'
$instanceType = 't3.micro'
$started = [DateTimeOffset]::UtcNow
$runId = $started.ToString('yyyyMMddTHHmmssZ') + '-' + ([guid]::NewGuid().ToString('N').Substring(0,8))
$out = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..')).Path "cdk.out/live-pilot-$runId"
New-Item -ItemType Directory -Path $out -Force | Out-Null

function Invoke-Aws {
    param([string[]] $Arguments)
    $result = & $AwsCli @Arguments --profile $Profile --region $region --no-cli-pager --cli-connect-timeout 10 --cli-read-timeout 30 --output json
    if ($LASTEXITCODE -ne 0) { throw "AWS request failed: $($Arguments[0]) $($Arguments[1])" }
    if ($result) { return ($result | ConvertFrom-Json) }
}

function Wait-PilotCondition {
    param([string] $Label, [scriptblock] $Check, [int] $Attempts = 24)
    for ($attempt = 0; $attempt -lt $Attempts; $attempt++) {
        if (& $Check) { return }
        Start-Sleep -Seconds 10
    }
    throw "Timed out waiting for $Label"
}

function Get-InstanceState {
    if (!$instanceId) { return $null }
    $response = Invoke-Aws @('ec2','describe-instances','--instance-ids',$instanceId)
    return $response.Reservations[0].Instances[0].State.Name
}

$identity = Invoke-Aws @('sts','get-caller-identity')
$account = $identity.Account
if ($identity.Arn -ne "arn:aws:iam::${account}:user/$userName") { throw 'Use the dedicated pilot IAM identity' }
$plan = Invoke-Aws @('freetier','get-account-plan-state')
if ($plan.accountPlanType -ne 'FREE' -or $plan.accountPlanStatus -ne 'ACTIVE' -or $plan.accountPlanRemainingCredits.amount -lt 1) {
    throw 'The approved Free-plan pilot requires an active plan with sufficient credits'
}
$bucket = "credit-guard-$alias-$account-$region"
$roleArn = "arn:aws:iam::${account}:role/credit-guard-$alias-ingestion-role"
$logGroup = "/aws/lambda/credit-guard-ec2-ingest-$alias"
$catalog = & (Join-Path $PSScriptRoot 'fetch-ec2-pilot-prices.ps1') -AwsCli $AwsCli -Profile $Profile -Region $region -InstanceType $instanceType
$prices = $catalog | ConvertFrom-Json
$rates = @($prices.rates)
$costEstimate = [decimal]($rates | Where-Object meter -eq 'ec2-compute').ratePerUnitUsd +
    8 * [decimal]($rates | Where-Object meter -eq 'ebs-storage').ratePerUnitUsd / 730
if ($costEstimate -gt 1) { throw 'Current hourly instance plus storage estimate exceeds the pilot guardrail' }
Set-Content -LiteralPath (Join-Path $out 'price-catalog.json') -Value $catalog -Encoding utf8
Write-Output ("Free-plan preflight passed. Estimated compute and 8 GiB storage per hour USD {0:N4}." -f $costEstimate)

$vpc = (Invoke-Aws @('ec2','describe-vpcs','--filters','Name=isDefault,Values=true')).Vpcs | Select-Object -First 1
$subnet = (Invoke-Aws @('ec2','describe-subnets','--filters',"Name=vpc-id,Values=$($vpc.VpcId)",'Name=default-for-az,Values=true')).Subnets | Sort-Object AvailabilityZone | Select-Object -First 1
$sg = (Invoke-Aws @('ec2','describe-security-groups','--filters',"Name=vpc-id,Values=$($vpc.VpcId)",'Name=group-name,Values=default')).SecurityGroups | Select-Object -First 1
$ami = (Invoke-Aws @('ssm','get-parameter','--name','/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64')).Parameter.Value
$image = (Invoke-Aws @('ec2','describe-images','--image-ids',$ami)).Images | Select-Object -First 1
$rootMap = $image.BlockDeviceMappings | Where-Object DeviceName -eq $image.RootDeviceName | Select-Object -First 1
if (!$subnet -or !$sg -or !$image -or !$rootMap -or $rootMap.Ebs.VolumeSize -gt 8 -or $image.Architecture -ne 'x86_64') {
    throw 'Pilot network or bounded compatible image unavailable'
}
$block = @(@{DeviceName=$image.RootDeviceName; Ebs=@{VolumeSize=8;VolumeType='gp3';DeleteOnTermination=$true}}) | ConvertTo-Json -Depth 6 -Compress -AsArray
$network = @(@{DeviceIndex=0; SubnetId=$subnet.SubnetId;Groups=@($sg.GroupId);AssociatePublicIpAddress=$false;DeleteOnTermination=$true}) | ConvertTo-Json -Depth 6 -Compress -AsArray
$instanceTags = 'ResourceType=instance,Tags=[{Key=Project,Value=CreditGuard},{Key=Purpose,Value=Pilot},{Key=Name,Value=credit-guard-pilot}]'
$volumeTags = 'ResourceType=volume,Tags=[{Key=Project,Value=CreditGuard},{Key=Purpose,Value=Pilot}]'
$launch = @('ec2','run-instances','--image-id',$ami,'--instance-type',$instanceType,'--count','1',
    '--network-interfaces',$network,'--block-device-mappings',$block,'--metadata-options','HttpTokens=required,HttpEndpoint=enabled',
    '--credit-specification','CpuCredits=standard','--tag-specifications',$instanceTags,$volumeTags,'--client-token',$runId)
$dryRunResult = & $AwsCli @launch --dry-run --profile $Profile --region $region 2>&1
if (($dryRunResult -join ' ') -notmatch 'DryRunOperation') { throw 'EC2 pilot launch dry-run was not authorized' }
$existingStacks = (Invoke-Aws @('cloudformation','list-stacks')).StackSummaries | Where-Object { $_.StackName -eq $stackName -and $_.StackStatus -ne 'DELETE_COMPLETE' }
if ($existingStacks) { throw 'An existing pilot stack must be reviewed before running' }
$existing = & $AwsCli s3api head-bucket --bucket $bucket --expected-bucket-owner $account --profile $Profile --region $region 2>&1
if ($LASTEXITCODE -eq 0 -or ($existing -join ' ') -notmatch '404|Not Found|NoSuchBucket') { throw 'The pilot asset bucket must be absent before this run' }

$bundle = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..')).Path 'services/estimator/dist/lambda-ec2-ingestion/index.js'
if (!(Test-Path -LiteralPath $bundle)) { throw 'Build the packaged ingestion Lambda before the pilot' }
$zip = Join-Path $out 'bundle.zip'
Compress-Archive -LiteralPath $bundle -DestinationPath $zip
$key = 'bundle-' + (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant() + '.zip'
$bucketCreated = $false
$instanceId = $null
$stackAttempted = $false
$evidence = $null
$failure = $null
$cleanupErrors = [System.Collections.Generic.List[string]]::new()
try {
    Invoke-Aws @('s3api','create-bucket','--bucket',$bucket) | Out-Null
    $bucketCreated = $true
    Invoke-Aws @('s3api','put-public-access-block','--bucket',$bucket,'--public-access-block-configuration','BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true') | Out-Null
    Invoke-Aws @('s3api','put-bucket-tagging','--bucket',$bucket,'--tagging','TagSet=[{Key=Project,Value=CreditGuard},{Key=Purpose,Value=Pilot}]') | Out-Null
    Invoke-Aws @('s3api','put-object','--bucket',$bucket,'--key',$key,'--body',$zip,'--server-side-encryption','AES256') | Out-Null
    Write-Output 'Private pilot artifact published.'

    $instance = Invoke-Aws $launch
    $instanceId = $instance.Instances[0].InstanceId
    if (!$instanceId) { throw 'EC2 launch response did not contain an instance' }
    Wait-PilotCondition 'instance running' { (Get-InstanceState) -eq 'running' } 18
    Invoke-Aws @('ec2','stop-instances','--instance-ids',$instanceId) | Out-Null
    Wait-PilotCondition 'instance stopped' { (Get-InstanceState) -eq 'stopped' } 18
    Write-Output 'Dedicated no-public-IP test instance created and stopped while deploying collector.'

    $env:CREDIT_GUARD_ACCOUNT_ALIAS = $alias
    $env:CREDIT_GUARD_EXPECTED_ACCOUNT_ID = $account
    $env:CREDIT_GUARD_REGION = $region
    $env:CREDIT_GUARD_ALLOWED_EC2_IDS = $instanceId
    $env:CREDIT_GUARD_EC2_PRICE_CATALOG = $catalog
    $env:CREDIT_GUARD_ASSET_BUCKET = $bucket
    $env:CREDIT_GUARD_ASSET_KEY = $key
    $env:CREDIT_GUARD_INGESTION_ROLE_ARN = $roleArn
    $env:CDK_OUTDIR = $out
    & node (Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..')).Path 'infra/dist/read-only-app.js')
    if ($LASTEXITCODE -ne 0) { throw 'Live assembly synthesis failed' }
    $template = Join-Path $out 'CreditGuardReadOnly.template.json'
    $parsed = Get-Content -LiteralPath $template -Raw | ConvertFrom-Json
    $types = @($parsed.Resources.PSObject.Properties.Value.Type)
    if ($types.Count -ne 6 -or ($types | Where-Object {$_ -like 'AWS::IAM::*'})) { throw 'Unexpected pilot resource set' }
    $templateBody = 'file://' + $template
    Invoke-Aws @('cloudformation','validate-template','--template-body',$templateBody) | Out-Null
    $stackAttempted = $true
    Invoke-Aws @('cloudformation','create-stack','--stack-name',$stackName,'--template-body',$templateBody,
        '--client-request-token',$runId,'--tags','Key=Project,Value=CreditGuard','Key=Purpose,Value=Pilot',
        '--timeout-in-minutes','10') | Out-Null
    Wait-PilotCondition 'collector stack creation' {
        $s = (Invoke-Aws @('cloudformation','describe-stacks','--stack-name',$stackName)).Stacks[0].StackStatus
        if ($s -match 'FAILED|ROLLBACK') { throw "Pilot stack failed: $s" }
        $s -eq 'CREATE_COMPLETE'
    } 36
    Write-Output 'Live read-only collector stack reached CREATE_COMPLETE.'

    $eventStart = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    Invoke-Aws @('ec2','start-instances','--instance-ids',$instanceId) | Out-Null
    Wait-PilotCondition 'pilot instance running after event' { (Get-InstanceState) -eq 'running' } 18
    for ($attempt = 0; $attempt -lt 24 -and !$evidence; $attempt++) {
        $logs = Invoke-Aws @('logs','filter-log-events','--log-group-name',$logGroup,'--start-time',"$eventStart",'--filter-pattern','"credit-guard.ec2-ingestion.record.v1"')
        foreach ($event in $logs.events) {
            $message = [string]$event.message
            $startJson = $message.IndexOf('{')
            if ($startJson -lt 0) { continue }
            try { $candidate = $message.Substring($startJson).Trim() | ConvertFrom-Json } catch { continue }
            if ($candidate.kind -ne 'credit-guard.ec2-ingestion.record.v1') { continue }
            if ($message.Contains($account) -or $message.Contains($instanceId)) { throw 'Redaction check failed on live log record' }
            $evidence = $candidate
            break
        }
        if (!$evidence) { Start-Sleep -Seconds 10 }
    }
    if (!$evidence) { throw 'No live ingestion record arrived within the bounded wait' }
    $evidence | ConvertTo-Json -Depth 40 | Set-Content -LiteralPath (Join-Path $out 'live-evidence.json') -Encoding utf8
    Write-Output 'Verified first real redacted EC2 lifecycle record from EventBridge and the packaged Lambda.'
} catch {
    $failure = $_
    Write-Output "Pilot halted: $($_.Exception.Message)"
    if ($stackAttempted) {
        try {
            $events = Invoke-Aws @('cloudformation','describe-stack-events','--stack-name',$stackName)
            $events.StackEvents | Where-Object ResourceStatus -match 'FAILED' |
                Select-Object LogicalResourceId,ResourceType,ResourceStatus | Format-Table -AutoSize | Out-String | Write-Output
        } catch {}
    }
} finally {
    # Remove only the exact pilot resources this run created. An ambiguous launch
    # response is reconciled by the unique client token and mandatory project tags.
    try {
        if (!$instanceId) {
            $found = Invoke-Aws @('ec2','describe-instances','--filters',"Name=client-token,Values=$runId",'Name=tag:Project,Values=CreditGuard','Name=tag:Purpose,Values=Pilot')
            $instanceId = @($found.Reservations.Instances | Where-Object {$_.State.Name -ne 'terminated'})[0].InstanceId
        }
        if ($instanceId) {
            Invoke-Aws @('ec2','terminate-instances','--instance-ids',$instanceId) | Out-Null
            Wait-PilotCondition 'instance termination' { (Get-InstanceState) -eq 'terminated' } 24
            Write-Output 'Pilot instance terminated.'
        }
    } catch { $cleanupErrors.Add('EC2 termination requires follow-up') }
    if ($stackAttempted) {
        try {
            $stack = (Invoke-Aws @('cloudformation','list-stacks')).StackSummaries |
                Where-Object {$_.StackName -eq $stackName -and $_.StackStatus -ne 'DELETE_COMPLETE'} | Select-Object -First 1
            if ($stack) {
                Invoke-Aws @('cloudformation','delete-stack','--stack-name',$stackName) | Out-Null
                Wait-PilotCondition 'stack deletion' {
                    $active = (Invoke-Aws @('cloudformation','list-stacks')).StackSummaries |
                        Where-Object {$_.StackName -eq $stackName -and $_.StackStatus -ne 'DELETE_COMPLETE'}
                    !$active
                } 36
            }
            Write-Output 'Pilot collector stack removed.'
        } catch { $cleanupErrors.Add('CloudFormation stack deletion requires follow-up') }
    }
    if ($bucketCreated) {
        try {
            Invoke-Aws @('s3api','delete-object','--bucket',$bucket,'--key',$key) | Out-Null
            Invoke-Aws @('s3api','delete-bucket','--bucket',$bucket) | Out-Null
            Write-Output 'Private pilot artifact bucket removed.'
        } catch { $cleanupErrors.Add('S3 artifact cleanup requires follow-up') }
    }
    $summary = [ordered]@{
        startedAtUtc = $started.ToString('o')
        finishedAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        passed = [bool]$evidence -and !$failure
        observedLive = [bool]$evidence
        cleanupComplete = $cleanupErrors.Count -eq 0
        cleanupErrors = @($cleanupErrors)
        priceVersion = $prices.priceVersion
        modeledHourlyEc2AndStorageUsd = $costEstimate
        billedCostUsd = $null
    }
    $summary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $out 'summary.json') -Encoding utf8
    $summary | ConvertTo-Json -Depth 8 | Write-Output
}
if ($failure -or $cleanupErrors.Count -gt 0) { exit 1 }
