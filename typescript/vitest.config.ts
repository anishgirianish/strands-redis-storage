import { defineConfig } from 'vitest/config'

// Unit tests only — fast, offline, no Redis server. They run the storage against the
// in-memory fakes in test/fakes.ts. Integration tests live under test/integ and run
// via `npm run test:integ` (vitest.integ.config.ts).
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['test/integ/**', 'node_modules/**', 'dist/**'],
    // Used by `npm run test:coverage`; CI uploads the lcov report to Codecov.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      reporter: ['text', 'lcov'],
    },
  },
})
