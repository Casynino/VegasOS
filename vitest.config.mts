import { defineConfig } from "vitest/config";
import path from "node:path";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "postgresql://nino@localhost:5432/vegas_hotel_test";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "server-only": path.resolve(import.meta.dirname, "tests/support/server-only.ts"),
    },
  },
  test: {
    // The whole suite tests the NORMAL (unlocked) behaviour; the staff-lockdown switch is read from this env, so it is
    // OFF here and one test (developer-login) turns it on with vi.stubEnv to prove the lockdown.
    env: { STAFF_LOCKDOWN: "false" },
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["src/**/*.test.ts"], environment: "node" },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          environment: "node",
          globalSetup: ["tests/support/global-setup.ts"],
          env: { DATABASE_URL: TEST_DB, DIRECT_URL: "", STAFF_LOCKDOWN: "false" },
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
