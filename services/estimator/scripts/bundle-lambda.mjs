import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const estimatorDir = path.resolve(scriptDir, '..');
const entryFile = path.join(estimatorDir, 'dist', 'ec2-ingestion-lambda.js');
const outDir = path.join(estimatorDir, 'dist', 'lambda-ec2-ingestion');
const outFile = path.join(outDir, 'index.js');

if (!fs.existsSync(entryFile)) {
  throw new Error(`Expected compiled Lambda entrypoint at ${entryFile}. Run tsc -b first.`);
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

fs.writeFileSync(
  path.join(outDir, 'package.json'),
  `${JSON.stringify(
    {
      name: 'credit-guard-ec2-ingestion-handler',
      private: true,
      type: 'commonjs',
      main: 'index.js',
    },
    null,
    2,
  )}\n`,
  'utf8',
);
