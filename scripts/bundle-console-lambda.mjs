#!/usr/bin/env node
// Bundle the hosted operator console Lambda: services/dashboard/dist/lambda-host.js plus the
// built web app. Output: services/dashboard/dist/lambda-console/{index.js, web/, cedar_wasm_bg.wasm}.
// Run after `pnpm build`.

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const root = resolve('.');
const entry = resolve(root, 'services/dashboard/dist/lambda-host.js');
const webDist = resolve(root, 'services/dashboard/web/dist');
const outDir = resolve(root, 'services/dashboard/dist/lambda-console');
if (!existsSync(entry)) throw new Error(`Missing ${entry}: run pnpm build first`);
if (!existsSync(resolve(webDist, 'index.html'))) throw new Error(`Missing ${webDist}/index.html: run pnpm build first`);

// esbuild is a dependency of @credit-guard/response; resolve it from there.
const esbuild = createRequire(resolve(root, 'services/response/package.json'))('esbuild');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
await esbuild.build({
  entryPoints: [entry],
  outfile: resolve(outDir, 'index.js'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  logLevel: 'silent',
  // The dashboard locates its web assets via import.meta.url; give CJS a real file URL.
  banner: { js: "var __cgImportMetaUrl = require('url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': '__cgImportMetaUrl' },
});
cpSync(webDist, resolve(outDir, 'web'), { recursive: true });
const cedarWasm = resolve(root, 'services/response/node_modules/@cedar-policy/cedar-wasm/nodejs/cedar_wasm_bg.wasm');
if (existsSync(cedarWasm)) copyFileSync(cedarWasm, resolve(outDir, 'cedar_wasm_bg.wasm'));
writeFileSync(
  resolve(outDir, 'package.json'),
  `${JSON.stringify({ name: 'credit-guard-console', private: true, type: 'commonjs', main: 'index.js' }, null, 2)}\n`,
);
console.log(`Bundled hosted console to ${outDir}`);
