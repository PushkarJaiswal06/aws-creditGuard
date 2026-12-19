import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const directory = resolve(process.env.CREDIT_GUARD_PRIVATE_DIR ?? 'cdk.out/s02-private');
const now = new Date();
const publishedAtUtc = now.toISOString();
const priceVersion = 'lambda-rates-v1.0.0';
const { parsePriceCatalog, SCHEMA_VERSION_V1 } = await import('../packages/contracts/dist/index.js');
const effectiveInterval = {
  startUtc: new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
  endUtc: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
};

function readRate(usage, meter, unit) {
  const response = JSON.parse(readFileSync(resolve(directory, `pricing-${usage}.json`), 'utf8').replace(/^\uFEFF/, ''));
  const matches = [];
  for (const raw of response.PriceList ?? []) {
    const entry = JSON.parse(raw);
    if (entry.product?.attributes?.regionCode !== 'us-east-1' ||
        entry.product?.attributes?.usagetype !== usage) continue;
    for (const term of Object.values(entry.terms?.OnDemand ?? {})) {
      for (const dimension of Object.values(term.priceDimensions ?? {})) {
        if (dimension.beginRange === '0' && /^\d+\.\d+$/.test(dimension.pricePerUnit?.USD ?? '')) {
          matches.push({ sku: entry.product.sku, dimension });
        }
      }
    }
  }
  if (matches.length !== 1) throw new Error(`Ambiguous public rate for ${usage}`);
  const { sku, dimension } = matches[0];
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    priceVersion,
    rateId: `aws-price-list-${sku}`,
    service: 'aws-lambda',
    region: 'us-east-1',
    sku,
    meter,
    unit,
    unitDivisor: 1,
    dimensions: { architecture: 'x86_64' },
    currency: 'USD',
    ratePerUnitDivisorUsd: dimension.pricePerUnit.USD,
    effectiveInterval,
    source: `AWS Price List GetProducts ${publishedAtUtc}; first on-demand tier, gross estimate`,
    roundingMode: 'HALF_UP',
  };
}
const catalog = parsePriceCatalog({
  schemaVersion: SCHEMA_VERSION_V1,
  priceVersion,
  publishedAtUtc,
  currency: 'USD',
  roundingPolicy: { internalAccumulation: 'exact-rational-bigint', displayScaleDecimals: 2, mode: 'HALF_UP' },
  rates: [readRate('Request', 'lambda-requests', 'requests'), readRate('Lambda-GB-Second', 'lambda-duration', 'gb-seconds')],
});
writeFileSync(resolve(directory, 'lambda-price-catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
console.log('Validated AWS-derived Lambda request and duration rates for the x86 pilot.');
