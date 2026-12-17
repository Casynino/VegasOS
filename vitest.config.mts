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
    // The whole suite tests the NORMAL (unlocked) behaviour; the staff- and guest-lockdown switches are read from these
    // env vars, so both are OFF here and one test each (developer-login / guest-lockdown) turns its switch on with
    // vi.stubEnv to prove the lockdown.
    env: { STAFF_LOCKDOWN: "false", GUEST_LOCKDOWN: "false" },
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
          env: { DATABASE_URL: TEST_DB, DIRECT_URL: "", STAFF_LOCKDOWN: "false", GUEST_LOCKDOWN: "false" },
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
