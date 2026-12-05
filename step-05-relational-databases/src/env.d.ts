// Ensures Wrangler secrets (`BETTER_AUTH_SECRET`, `DATABASE_URL`) remain typed
// on `Env` even on a fresh clone before `.dev.vars` is created locally.
interface Env {
  BETTER_AUTH_SECRET: string;
  DATABASE_URL: string;
}
