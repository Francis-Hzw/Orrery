import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    // Hosted Windows runners need headroom for real SQLite flushes and reopens.
    // Keep isolation and assertions intact while bounding CPU/disk contention.
    maxWorkers: process.env.CI ? 2 : undefined,
    testTimeout: process.env.CI ? 15_000 : 5_000,
  },
})
