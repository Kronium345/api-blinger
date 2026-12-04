import { defineConfig } from 'vitest/config';

// Integration suite against a real MongoDB replica set (in-memory, or MONGODB_TEST_URI if set).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.mongo.test.ts'],
    setupFiles: ['tests/helpers/setup-env.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
