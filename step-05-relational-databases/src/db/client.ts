import { Client, type ClientConfig } from "pg";

const PLACEHOLDER_HOST = "ep-example-123456.ap-southeast-1.aws.neon.tech";
const PLACEHOLDER_PASSWORD = "replace-with-password";

function isLoopbackPgHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/**
 * Validates `DATABASE_URL` and converts it into an explicit `pg` `ClientConfig`
 * that works identically in Cloudflare Workers (`workerd`) and Node.js scripts.
 *
 * Note on Neon URLs in `workerd`: Neon's dashboard often appends
 * `channel_binding=require` (`SCRAM-SHA-256-PLUS`), which relies on raw peer
 * certificate bytes that `workerd`'s `node:tls` shim does not expose. Stripping
 * `sslmode` / `channel_binding` from the URL query and enforcing verified TLS via
 * `ssl: { rejectUnauthorized: true }` keeps full certificate verification while
 * remaining compatible with both Workers and Node.js.
 */
export function buildPgClientConfig(
  rawConnectionString: string | undefined,
): ClientConfig {
  const trimmed = rawConnectionString?.trim() ?? "";
  if (!trimmed) {
    throw new Error(
      "DATABASE_URL is not configured. Set it in `.dev.vars` for local runs and via `npx wrangler secret put DATABASE_URL` for production.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      "DATABASE_URL is not a valid PostgreSQL connection URL (`postgresql://...`).",
    );
  }

  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(
      "DATABASE_URL must start with `postgresql://` or `postgres://`.",
    );
  }

  if (
    parsed.hostname === PLACEHOLDER_HOST ||
    decodeURIComponent(parsed.password) === PLACEHOLDER_PASSWORD
  ) {
    throw new Error(
      "DATABASE_URL still holds the placeholder value from `.dev.vars.example`. Replace it in `.dev.vars` with your real Neon branch connection string.",
    );
  }

  const localHost = isLoopbackPgHost(parsed.hostname);
  const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
  parsed.searchParams.delete("sslmode");
  parsed.searchParams.delete("channel_binding");

  return {
    connectionString: parsed.toString(),
    ssl:
      localHost && (sslMode === "disable" || !sslMode)
        ? false
        : { rejectUnauthorized: true },
    connectionTimeoutMillis: 15_000,
    query_timeout: 20_000,
    application_name: "learn-mcp-step-05",
  };
}

/**
 * Opens a short-lived `pg.Client` for one request or CLI task, attaches an
 * `error` listener before connecting so a dropped socket logs cleanly instead of
 * crashing the Worker with an unhandled error event, runs `fn`, and always closes
 * the client in `finally`.
 *
 * Workers must never share a `pg.Client` across requests because TCP/TLS sockets
 * are bound to the request context that opened them.
 */
export async function withPgClient<T>(
  connectionString: string | undefined,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const config = buildPgClientConfig(connectionString);
  const client = new Client(config);
  let closing = false;

  client.on("error", (err) => {
    // `workerd`'s `node:tls` shim can emit "This socket has been closed." during
    // normal `client.end()` teardown when Neon's pooler closes its half of TLS.
    if (closing && err.message.includes("socket has been closed")) {
      return;
    }
    // Log only the error message — never connection strings or row contents.
    console.error("[postgres-client] Unexpected connection error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end().catch(() => {
      // Ignore close errors after the work has already completed or failed.
    });
  }
}
