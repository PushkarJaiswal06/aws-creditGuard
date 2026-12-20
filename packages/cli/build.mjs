import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, existsSync, chmodSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const esbuild = createRequire(join(repo, 'services/response/package.json'))('esbuild');
// Each release has a fresh staging tree. Never copy a workspace, cdk.out or an
// existing deployment directory into the npm tarball.
const out = join(here, 'dist', 'release-' + Date.now());
function file(name) {
  const path = join(out, name);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}
const copy = name => copyFileSync(join(repo, name), file(name));
for (const name of ['cli.mjs', 'iam.mjs', 'README.md']) copyFileSync(join(here, name), file(name));
chmodSync(file('cli.mjs'), 0o755);
copyFileSync(join(here, 'release.json'), file('package.json'));
copy('infra/s02-pilot-workload.json');
for (const name of ['console-template', 'prepare-s02-stack-template', 'prepare-s02-live-rates']) copy('scripts/' + name + '.mjs');

const response = 'services/response/dist/';
const consoleDir = 'services/dashboard/dist/lambda-console/';
for (const name of ['index.js', 'package.json', 'cedar_wasm_bg.wasm']) copy(response + 'lambda-s02-workers/' + name);
const web = 'services/dashboard/web/dist/';
copyFileSync(join(repo, web, 'index.html'), file(consoleDir + 'web/index.html'));
for (const name of readdirSync(join(repo, web, 'assets'))) {
  if (!/^[\w.-]+\.(js|css|woff2|svg|png)$/.test(name)) throw Error('Unexpected dashboard asset: ' + name);
  copyFileSync(join(repo, web, 'assets', name), file(consoleDir + 'web/assets/' + name));
}
const options = { platform: 'node', target: 'node22', bundle: true, logLevel: 'error', minify: true };
await esbuild.build({
  ...options, format: 'cjs', entryPoints: [join(repo, 'services/dashboard/dist/lambda-host.js')],
  outfile: file(consoleDir + 'index.js'),
  banner: { js: "var cgUrl = require('node:url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': 'cgUrl' },
});
writeFileSync(file(consoleDir + 'package.json'), '{"type":"commonjs","private":true}');
for (const dir of [consoleDir, response, 'infra/dist/']) {
  copyFileSync(join(repo, response, 'lambda-s02-workers/cedar_wasm_bg.wasm'), file(dir + 'cedar_wasm_bg.wasm'));
}
for (const [src, dest] of [
  ['infra/dist/s02-deploy-app.js'], [response + 'bootstrap-cli.js'],
  [response + 'setup-config.js', response + 'index.js'], ['packages/contracts/dist/index.js'],
]) {
  if (!existsSync(join(repo, src))) throw Error('Run pnpm build before staging ' + src);
  await esbuild.build({
    ...options, format: 'esm', entryPoints: [join(repo, src)], outfile: file(dest ?? src),
    external: ['aws-cdk-lib', 'constructs'],
    ...(src.startsWith('infra/') ? { alias: { '@credit-guard/response': join(repo, response, 'workflow.js') } } : {}),
    banner: { js: "import {createRequire as cgRequire} from 'node:module'; import {fileURLToPath as cgPath} from 'node:url'; import {dirname as cgDir} from 'node:path'; const require=cgRequire(import.meta.url),__filename=cgPath(import.meta.url),__dirname=cgDir(__filename);" },
  });
}

// Adapt only the build/tool locations of the repository entry points in staging.
// Fail the release on contract drift instead of falling back to pnpm or a local checkout.
for (const name of ['setup-guard', 'deploy-console', 'deploy-s02']) {
  const path = 'scripts/' + name + '.mjs';
  let body = readFileSync(join(repo, path), 'utf8').replaceAll('\r\n', '\n');
  function change(pattern, replacement) {
    const next = body.replace(pattern, () => replacement);
    if (next === body) throw Error('CLI integration changed: ' + path + ' ' + pattern);
    body = next;
  }
  if (name === 'setup-guard') {
    change('[script, ...argv]', '[asset(script), ...argv]');
    change("node('scripts/deploy-s02.mjs', [", "writeFileSync(resolve(PRIV, 'cli-targets.json'), JSON.stringify({primaryName, actionable, ec2Enabled}));\nnode('scripts/deploy-s02.mjs', [");
    change("if (flag('no-schedule')) {", "if (flag('no-schedule')) {\n  aws(['events', 'disable-rule', '--name', 'credit-guard-scheduled-investigator-' + alias]);");
    change(/console\.log\(\x60\\nNext:.*$/m, '');
    change('!/^CreditGuardS02/i.test', '!/^(CreditGuardS02|credit-guard-console-)/i.test');
  } else if (name === 'deploy-console') {
    change('JSON.stringify(t, null, 2)', "JSON.stringify(process.env.CREDIT_GUARD_SCOPED_IAM === 'true' ? restrictTemplate(t, account, alias) : t, null, 2)");
    change(/await step\('Bundle console Lambda'[^]*?\n\}\);/, '');
    change("resolve('services/dashboard/dist/lambda-console')", "asset('services/dashboard/dist/lambda-console')");
    change(/console\.log\(\x60Next: node scripts\/deploy-s02.*$/m, '');
  } else {
    change('const body = readFileSync(templatePath);', `if (process.env.CREDIT_GUARD_SCOPED_IAM === 'true') {
    const bounded = restrictTemplate(JSON.parse(readFileSync(templatePath, 'utf8')), account, ALIAS);
    if (name === WORKLOAD_STACK) templatePath = join(PRIV, 'bounded-workload.json');
    writeFileSync(templatePath, JSON.stringify(bounded));
  }
  const body = readFileSync(templatePath);`);
    change("CREDIT_GUARD_S02_MANUAL_STAGE: 'true'", "CREDIT_GUARD_S02_MANUAL_STAGE: process.env.CREDIT_GUARD_SCOPED_IAM === 'true' ? 'false' : 'true'");
    change("await step('Ensure $default API stage'", "if (process.env.CREDIT_GUARD_SCOPED_IAM !== 'true') await step('Ensure $default API stage'");
    change("resolve('infra/s02-pilot-workload.json')", "asset('infra/s02-pilot-workload.json')");
    change("mkdtempSync(join(tmpdir(), 'cg-synth-'))", "mkdtempSync(join(PRIV, 'cg-synth-'))");
    change(/if \(!flag\('skip-build'\)\).*?\n/, '');
    // Direct CDK App.synth() uses the same context as the CDK CLI.
    change(/function run\(file, argv, env = \{\}\) \{[^]*?\n\}/, String.raw`function run(file, argv, env = {}) {
  if (file === 'pnpm' && argv[2] === 'synth') {
    const context = {};
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] !== '-c') continue;
      const pair = argv[++i], split = pair.indexOf('=');
      context[pair.slice(0, split)] = pair.slice(split + 1);
    }
    context.dashboardBaseUrl = CONSOLE_URLS || context.dashboardBaseUrl;
    env.CDK_CONTEXT_JSON = JSON.stringify(context);
    env.CDK_OUTDIR = argv[argv.indexOf('-o') + 1];
    argv = ['infra/dist/s02-deploy-app.js'];
  } else if (file !== 'node') throw Error('Unexpected build dependency');
  execFileSync(process.execPath, [asset(argv[0]), ...argv.slice(1)], {
    stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...env },
  });
}`);
    change(/console\.log\('Next: apply trusted bootstrap.*$/m, '');
  }
  body = body.trimEnd().replace(/^#!.*\n/, '');
  if (name !== 'setup-guard') body = "import { restrictTemplate } from '../iam.mjs';\n" + body;
  writeFileSync(file(path), "import { fileURLToPath } from 'node:url';\nconst asset = name => fileURLToPath(new URL('../' + name, import.meta.url));\n" + body.replace(/^#!.*\n/, '') + '\n');
}
console.log(out);
