import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function releaseFor({ GITHUB_REF: ref, GITHUB_RUN_NUMBER: run, GITHUB_RUN_ATTEMPT: attempt }, base) {
  if (ref?.startsWith('refs/tags/')) {
    const match = /^refs\/tags\/v((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})$/.exec(ref);
    if (!match) throw Error('Stable releases require a vX.Y.Z tag.');
    return { version: match[1], channel: 'latest' };
  }
  if (![run, attempt].every(n => /^[1-9]\d*$/.test(n))) throw Error('Missing CI run number or attempt.');
  return { version: base.split('-')[0] + '-next.' + run + '.' + attempt, channel: 'next' };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = join(process.argv[2], 'package.json');
  const pkg = JSON.parse(readFileSync(file));
  if (pkg.name !== '@credit-guard/cli' || pkg.scripts || pkg.bin?.['credit-guard'] !== 'cli.mjs') {
    throw Error('Expected the staged CLI package.');
  }
  const { version, channel } = releaseFor(process.env, pkg.version);
  pkg.name = '@pushkar06/credit-guard';
  pkg.version = version;
  pkg.repository = { type: 'git', url: 'git+https://github.com/PushkarJaiswal06/aws-creditGuard.git' };
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
  console.log('channel=' + channel);
  console.log('version=' + version);
}
