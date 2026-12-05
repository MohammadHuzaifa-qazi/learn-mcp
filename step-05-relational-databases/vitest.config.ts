import fs from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export type NeonMigrationFile = {
  filename: string;
  sql: string;
};

function readLocalDevVars(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const vars: Record<string, string> = {};
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

function readNeonMigrations(dirPath: string): NeonMigrationFile[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  return fs
    .readdirSync(dirPath)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b))
    .map((filename) => ({
      filename,
      sql: fs.readFileSync(path.join(dirPath, filename), "utf8"),
    }));
}

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc the Worker deploys with, preloads D1 auth migrations and
// numbered Neon SQL migrations, and connects directly to a real Postgres
// test/dev branch (`TEST_DATABASE_URL` or `DATABASE_URL`).
export default defineConfig(async () => {
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "migrations"),
  );
  const neonMigrations = readNeonMigrations(
    path.join(import.meta.dirname, "db", "migrations"),
  );
  const devVars = readLocalDevVars(path.join(import.meta.dirname, ".dev.vars"));
  const databaseUrl =
    process.env.TEST_DATABASE_URL?.trim() ||
    devVars.TEST_DATABASE_URL?.trim() ||
    process.env.DATABASE_URL?.trim() ||
    devVars.DATABASE_URL?.trim() ||
    "";

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            BETTER_AUTH_SECRET: "vitest-only-better-auth-secret-32-chars-minimum",
            BETTER_AUTH_URL: "http://localhost",
            DATABASE_URL: databaseUrl,
            TEST_MIGRATIONS: migrations,
            TEST_NEON_MIGRATIONS: neonMigrations,
          },
        },
      }),
    ],
    test: {
      // Allow extra time for cold-starting workerd, EdDSA JWKS generation, and cross-region Neon TLS round-trips.
      testTimeout: 90_000,
      hookTimeout: 60_000,
    },
  };
});
