import { defineConfig } from 'vitest/config';

// Fast suite: unit, security and HTTP tests with an in-process fake database. No network, no MongoDB.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/**/*.mongo.test.ts', 'node_modules/**'],
    setupFiles: ['tests/helpers/setup-env.ts'],
    restoreMocks: true,
  },
});
