import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@credit-guard/contracts': fileURLToPath(
        new URL('./packages/contracts/src/index.ts', import.meta.url),
      ),
      '@credit-guard/collectors': fileURLToPath(
        new URL('./services/collectors/src/index.ts', import.meta.url),
      ),
      '@credit-guard/response': fileURLToPath(
        new URL('./services/response/src/index.ts', import.meta.url),
      ),
      '@credit-guard/estimator': fileURLToPath(
        new URL('./services/estimator/src/index.ts', import.meta.url),
      ),
      '@credit-guard/infra': fileURLToPath(
        new URL('./infra/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    fileParallelism: false,
    include: ['tests/scenarios/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15000,
  },
});
