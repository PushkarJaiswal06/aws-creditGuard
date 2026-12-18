param(
    [Parameter(Mandatory)] [string] $AwsCli,
    [Parameter(Mandatory)] [string] $Profile,
    [Parameter(Mandatory)] [string] $Region,
    [Parameter(Mandatory)] [string] $InstanceType
)
$ErrorActionPreference = 'Stop'
$env:AWS_PAGER = ''
$observed = [DateTimeOffset]::UtcNow
$version = 'ec2-price-list-' + $observed.ToString('yyyyMMddTHHmmssZ')

function Get-RegionalRate {
    param([string[]] $Filters, [string] $ExpectedUnit, [string] $Meter, [string] $Unit, [hashtable] $Dimensions)
    $regionFilter = "Type=TERM_MATCH,Field=regionCode,Value=$Region"
    $response = & $AwsCli pricing get-products --profile $Profile --region us-east-1 --service-code AmazonEC2 --filters $regionFilter @Filters --output json
    if ($LASTEXITCODE -ne 0) { throw "Price List query failed for $Meter" }
    $products = $response | ConvertFrom-Json -Depth 40
    $matches = @(
        foreach ($entry in $products.PriceList) {
            $product = $entry | ConvertFrom-Json -Depth 40
            foreach ($term in $product.terms.OnDemand.PSObject.Properties.Value) {
                foreach ($rate in $term.priceDimensions.PSObject.Properties.Value) {
                    if ($rate.unit -eq $ExpectedUnit -and $rate.beginRange -eq '0' -and $rate.endRange -eq 'Inf' -and $rate.pricePerUnit.USD) {
                        [pscustomobject] @{ sku = $product.product.sku; amount = [string] $rate.pricePerUnit.USD; effective = [DateTimeOffset] $term.effectiveDate }
                    }
                }
            }
        }
    )
    if ($matches.Count -ne 1) { throw "Expected a unique on-demand price for $Meter, received $($matches.Count)" }
    $selected = $matches[0]
    if ($selected.effective -gt $observed) { throw "Future price for $Meter" }
    return [ordered] @{
        schemaVersion = '1.0.0'
        priceVersion = $version
        rateId = "$Meter-$($selected.sku)"
        service = 'aws-ec2'
        region = $Region
        sku = $selected.sku
        meter = $Meter
        unit = $Unit
        dimensions = $Dimensions
        currency = 'USD'
        ratePerUnitUsd = $selected.amount
        effectiveInterval = @{
            startUtc = $selected.effective.UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ')
            endUtc = $observed.AddHours(24).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ')
        }
        source = 'aws-price-list-api'
        roundingMode = 'HALF_UP'
    }
}

$compute = Get-RegionalRate -Filters @(
    "Type=TERM_MATCH,Field=instanceType,Value=$InstanceType",
    'Type=TERM_MATCH,Field=operatingSystem,Value=Linux',
    'Type=TERM_MATCH,Field=tenancy,Value=Shared',
    'Type=TERM_MATCH,Field=preInstalledSw,Value=NA',
    'Type=TERM_MATCH,Field=capacitystatus,Value=Used'
) -ExpectedUnit Hrs -Meter ec2-compute -Unit instance-hours -Dimensions @{instanceType=$InstanceType; operatingSystem='Linux';tenancy='shared'}

$storage = Get-RegionalRate -Filters @(
    'Type=TERM_MATCH,Field=volumeApiName,Value=gp3',
    'Type=TERM_MATCH,Field=productFamily,Value=Storage',
    'Type=TERM_MATCH,Field=usagetype,Value=EBS:VolumeUsage.gp3'
) -ExpectedUnit GB-Mo -Meter ebs-storage -Unit gb-months -Dimensions @{ebsVolumeType='gp3'}

[ordered] @{
    schemaVersion = '1.0.0'
    priceVersion = $version
    publishedAtUtc = $observed.UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ')
    currency = 'USD'
    rates = @($compute,$storage)
} | ConvertTo-Json -Depth 12 -Compress
