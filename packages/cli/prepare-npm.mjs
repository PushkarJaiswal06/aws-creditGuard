// Give a tested local tarball a personal npm scope. No registry or AWS calls.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [scope, expectedDigest] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(scope ?? '') || !/^[0-9a-f]{64}$/i.test(expectedDigest ?? '')) {
  throw Error('Usage: node packages/cli/prepare-npm.mjs <your-npm-username> <reviewed-tarball-sha256>');
}
const dir = dirname(fileURLToPath(import.meta.url));
const release = JSON.parse(readFileSync(join(dir, 'release.json')));
const dist = join(dir,'dist');
const filename = 'credit-guard-cli-' + release.version + '.tgz';
const bytes = readFileSync(join(dist,filename));
if (createHash('sha256').update(bytes).digest('hex') !== expectedDigest.toLowerCase()) {
  throw Error('Release checksum mismatch. Do not publish this file.');
}
const staging = mkdtempSync(join(dist,'npm-'));
execFileSync('tar', ['-xzf','-','-C', staging], {input:bytes});
const location = join(staging,'package');
const manifest = join(location,'package.json');
const pkg = JSON.parse(readFileSync(manifest));
if (pkg.name !== release.name || pkg.version !== release.version || pkg.scripts || pkg.bin?.['credit-guard'] !== 'cli.mjs') {
  throw Error('Unexpected package metadata.');
}
pkg.name = '@' + scope + '/credit-guard';
pkg.publishConfig = { access:'public', registry:'https://registry.npmjs.org/' };
writeFileSync(manifest, JSON.stringify(pkg,null,2) + '\n');
console.log(location);
