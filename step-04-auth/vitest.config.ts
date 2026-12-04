import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc the Worker deploys with, and preloads D1 SQL migrations.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "migrations"),
  );

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            // Test-only secret and URL so `npm test` passes on a fresh clone without `.dev.vars`.
            BETTER_AUTH_SECRET: "vitest-only-better-auth-secret-32-chars-minimum",
            BETTER_AUTH_URL: "http://localhost",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      // Allow extra time for cold-starting workerd and EdDSA JWKS key generation.
      testTimeout: 25_000,
    },
  };
});
