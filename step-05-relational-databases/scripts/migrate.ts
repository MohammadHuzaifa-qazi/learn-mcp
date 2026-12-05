import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { withPgClient } from "../src/db/client.ts";
import { applySqlMigrations, type SqlMigrationInput } from "../src/db/migrate.ts";

function loadDevVarsIfNeeded(stepDir: string): void {
  const devVarsPath = path.join(stepDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return;
  }
  const raw = fs.readFileSync(devVarsPath, "utf8");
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
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

function readMigrationsFromDisk(migrationsDir: string): SqlMigrationInput[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    throw new Error(`No .sql files found in ${migrationsDir}`);
  }

  return files.map((filename) => ({
    filename,
    sql: fs.readFileSync(path.join(migrationsDir, filename), "utf8"),
  }));
}

async function main(): Promise<void> {
  const stepDir = path.resolve(import.meta.dirname, "..");
  loadDevVarsIfNeeded(stepDir);

  const migrationsDir = path.join(stepDir, "db", "migrations");
  const migrations = readMigrationsFromDisk(migrationsDir);

  const useProd = process.argv.slice(2).includes("--prod");
  const connectionString = useProd
    ? process.env.PROD_DATABASE_URL
    : process.env.DATABASE_URL;
  if (useProd && !connectionString?.trim()) {
    throw new Error(
      "PROD_DATABASE_URL is not set in environment or `.dev.vars` for `--prod` migration.",
    );
  }

  const result = await withPgClient(connectionString, async (client) => {
    return applySqlMigrations(client, migrations);
  });

  console.log(
    `Neon PostgreSQL migration summary (${useProd ? "production branch" : "dev branch"}):`,
  );
  console.log(
    `  Applied (${result.applied.length}): ${result.applied.length > 0 ? result.applied.join(", ") : "none"}`,
  );
  console.log(
    `  Already up-to-date (${result.skipped.length}): ${result.skipped.length > 0 ? result.skipped.join(", ") : "none"}`,
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Migration failed: ${message}`);
  process.exitCode = 1;
});
