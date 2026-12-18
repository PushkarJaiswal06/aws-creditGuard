import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const responseDir = path.resolve(scriptDir, '..');
const entryFile = path.join(responseDir, 'dist', 's02-lambda-workers.js');
const outDir = path.join(responseDir, 'dist', 'lambda-s02-workers');
const outFile = path.join(outDir, 'index.js');

if (!fs.existsSync(entryFile)) {
  throw new Error(`Expected compiled S02 workers entrypoint at ${entryFile}. Run tsc -b first.`);
}

fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [entryFile],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  logLevel: 'silent',
});

// Copy Cedar WASM binary next to bundled CJS index.js so @cedar-policy/cedar-wasm loads in Lambda
const cedarWasmSrc = path.join(
  responseDir,
  'node_modules',
  '@cedar-policy',
  'cedar-wasm',
  'nodejs',
  'cedar_wasm_bg.wasm',
);
if (!fs.existsSync(cedarWasmSrc)) {
  throw new Error(`Missing Cedar WASM binary at ${cedarWasmSrc}`);
}
fs.copyFileSync(cedarWasmSrc, path.join(outDir, 'cedar_wasm_bg.wasm'));

fs.writeFileSync(
  path.join(outDir, 'package.json'),
  `${JSON.stringify(
    {
      name: 'credit-guard-s02-response-workers',
      private: true,
      type: 'commonjs',
      main: 'index.js',
    },
    null,
    2,
  )}\n`,
  'utf8',
);
