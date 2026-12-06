import { defineConfig } from 'vitest/config'

// Integration tests — run against REAL servers through the real client libraries:
// a standalone Valkey, a three-primary Valkey cluster, and an Upstash-compatible REST
// proxy. test/integ/global-setup.ts starts them with Docker Compose and removes them
// afterwards; set STRANDS_INTEG_SKIP_DOCKER=1 when the same ports are served some other way.
export default defineConfig({
  test: {
    include: ['test/integ/**/*.test.ts'],
    globalSetup: ['test/integ/global-setup.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    retry: 0,
  },
})
