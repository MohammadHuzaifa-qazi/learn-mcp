# Step 04 Notes: Adding Authorization with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.muhammadhuzaifa.workers.dev/mcp
**Project Defence Video:** https://drive.google.com/file/d/1NLCKBgQSEcezNwFx7qTYaZDbvez3yIq8/view

**Done when:** Only signed-in OAuth 2.1 users can call `/mcp`, every user belongs to a company (tenant) with a live D1-checked role (`admin` or `member`), notes in Workers KV are strictly isolated per company and user (`org:<orgId>:user:<userId>:note:<noteId>`), `list_company_members` refuses `member` callers with a clear 403 error, and sign-in works end to end in both Claude and ChatGPT.

---

## What I Built

Protected Stockroom's account notes MCP server (`learn-mcp-step-04`) behind **OAuth 2.1 authorization** using **Better Auth (`1.7.29`)** and **Cloudflare D1**, with multi-tenant companies and roles via Better Auth's `organization` plugin:

1. **Dedicated Step 04 Cloudflare Resources:**
   - **Workers KV (`env.NOTES`):** `learn-mcp-step-04-notes` (`898a95ca05fa48fdb81e362fa3d1084c`) — isolated from Steps 02 and 03.
   - **Cloudflare D1 (`env.DB`):** `learn-mcp-step-04-auth` (`10b17fc4-2a93-4972-9793-b8434b42b699`) — used strictly for Better Auth tables (`user`, `session`, `account`, `verification`, `jwks`, `organization`, `member`, `invitation`, `oauthClient`, `oauthResource`, `oauthClientResource`, `oauthRefreshToken`, `oauthAccessToken`, `oauthConsent`, `oauthClientAssertion`).
2. **Better Auth + MCP OAuth 2.1 + Organizations (`src/auth.ts`):**
   - Native Cloudflare D1 binding (`database: env.DB` — auto-detected by Better Auth's built-in Kysely D1 SQLite dialect, with no Drizzle ORM and no Hono router).
   - **`jwt()` (`better-auth/plugins`):** Stores asymmetric signing keys in D1 (`jwks`) and exposes `/api/auth/jwks`.
   - **`organization({ creatorRole: "admin" })` (`better-auth/plugins`):** Gives every user a company (tenant) and role (`admin` or `member`). A `databaseHooks.user.create.after` hook automatically creates a personal company (`"<Name>'s Company"`) with `role = 'admin'` on first sign-up, and `databaseHooks.session.create.before` populates `activeOrganizationId`.
   - **`mcp(...)` (`@better-auth/mcp`):** Acts as the single OAuth 2.1 authorization server + RFC 9728 protected-resource metadata endpoint (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`), binds issued tokens to `resource: "<origin>/mcp"` (RFC 8707), records the user's chosen company via `postLogin.consentReferenceId`, and embeds `org_id` in signed JWT access tokens via `customAccessTokenClaims`.
   - **`cimd(...)` (`@better-auth/cimd`):** Enables **Client ID Metadata Documents** (`metadataProfile: "mcp-2026-07-28"`), advertising `client_id_metadata_document_supported: true` in OAuth Authorization Server metadata. Dynamic Client Registration (`/api/auth/oauth2/register`) is kept enabled only as the spec-allowed fallback.
   - **Self-contained `/login` and `/consent` UI (`src/auth-pages.ts`):** Zero-external-request HTML pages with sign-in / create-account tabs and a company picker before approving OAuth scopes.
3. **Protected `/mcp` Endpoint & Live Role Checks (`src/index.ts`, `src/auth.ts`):**
   - `requireMcpAuth` verifies JWT signature, issuer, `azp`, expiry, and RFC 8707 audience (`<origin>/mcp`), returning `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata="..."` when missing or invalid.
   - `resolveCallerContext` reads `userId` (`sub`) and `orgId` (`org_id`) exclusively from the verified JWT — never from tool inputs — and queries D1 `member` **on every request** to resolve the user's current `role` (`admin` or `member`), immediately enforcing demotions or removals.
4. **Per-Company, Per-User KV Notes + Admin Tool (`src/notes.ts`, `src/server.ts`):**
   - Every KV key uses `org:<orgId>:user:<userId>:note:<noteId>`, and `list_notes` / `resources/list` scan only `org:<orgId>:user:<userId>:note:`.
   - Added **`list_company_members`** (`readOnlyHint: true`): lists members and roles in `caller.orgId` for `admin` callers, and returns a recoverable `403 Forbidden` tool error when called by a `member`.

---

## Key Decisions Explained

### 1. Client Registration: CIMD vs. Dynamic Client Registration (Claude & ChatGPT)
- **Observed live in production D1 (`oauthClient` table): BOTH Claude and ChatGPT used Client ID Metadata Documents (`clientDiscoveryId = "cimd"`):**
  - **Claude (`claude.ai`):** Connected via CIMD with `clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata"` (`name = "Claude"`, `clientDiscoveryId = "cimd"`), because our authorization server advertises `client_id_metadata_document_supported: true`.
  - **ChatGPT:** Connected via CIMD with `clientId = "https://chatgpt.com/oauth/client.json"` (`name = "ChatGPT"`, `clientDiscoveryId = "cimd"`), fetched and validated by our Worker against `metadataProfile: "mcp-2026-07-28"`. *(Tested on the deployed Cloudflare Worker, because local `wrangler dev` residential IPs can receive an HTTP 403 bot challenge from `chatgpt.com`.)*
- **Fallback: Dynamic Client Registration (DCR).** `allowDynamicClientRegistration: true` and `allowUnauthenticatedClientRegistration: true` (`clientRegistrationDefaultApplicationType: "infer"`) remain enabled at `/api/auth/oauth2/register` only as the backward-compatibility fallback permitted by the `2026-07-28` spec for older MCP clients and local tools (such as MCP Inspector).

### 2. Deduplicating Zod (`alias: { "zod/v4": "zod" }`)
`@modelcontextprotocol/server` imports `"zod/v4"` while `better-auth` and our server import `"zod"`. Bundling two copies causes `ZodLazy is not a constructor` at startup. Adding `"alias": { "zod/v4": "zod" }` in `wrangler.jsonc` resolves both specifiers to the single installed Zod 4 instance across `wrangler dev`, `wrangler deploy`, and `@cloudflare/vitest-plugin` without adding a separate Vite build pipeline.

### 3. Improvement Made After Live Two-Account Testing (Switch Account on Re-Connect)
When testing a second MCP account in the same browser, Better Auth reused the browser's existing session cookie and saved `oauthConsent` row, silently connecting the second client session to the first account. To prevent accidental account reuse in shared browser sessions, I configured `selectAccount: { page: "/consent", shouldRedirect: async () => true }` in `src/auth.ts` and added a **Switch Account (Sign in as another user)** button on `/consent` (`src/auth-pages.ts`) that calls `/api/auth/sign-out` and redirects cleanly to `/login` with the signed `oauth_query` intact.

---

## Security Review Summary

1. **Token & Audience Validation:** `requireMcpAuth` validates JWT signatures in-process against D1 JWKS, enforces `iss`, `azp`, `exp`, and requires `aud` to match `<origin>/mcp` (RFC 8707). Tampered tokens and tokens minted without the `/mcp` resource indicator are rejected with `401`.
2. **Tenant & Role Integrity:** Neither `orgId`, `userId`, nor `role` is ever accepted in a tool argument. `userId` and `orgId` come from the verified token, `consentReferenceId` verifies D1 membership before binding `org_id` at consent time, and `resolveCallerContext` re-queries D1 `member` on every `/mcp` call so demotions (`admin` → `member`) and member removals take effect on the very next request.
3. **Redirect URIs & Origin Pinning:** In production, `resolveBaseOrigin` pins the issuer and resource origin strictly to `env.BETTER_AUTH_URL` (ignoring untrusted `Host` headers). Better Auth enforces exact registered `redirect_uri` matching at `/oauth2/authorize` and PKCE (`S256`) for public clients.
4. **Secrets:** `BETTER_AUTH_SECRET` lives only in git-ignored `.dev.vars` locally and `wrangler secret put` in production; `.dev.vars.example` holds placeholders only, and `assertValidAuthSecret` refuses missing, short (`< 32` chars), or placeholder secrets at startup.
5. **CORS & CSRF Separation:** Public Bearer/discovery endpoints (`/mcp`, `/.well-known/*`, `/api/auth/jwks`, `/api/auth/oauth2/token`, `/api/auth/oauth2/register`) expose CORS headers **without** `Access-Control-Allow-Credentials`, while cookie-bearing endpoints (`/login`, `/consent`, `/api/auth/sign-in/*`, `/api/auth/sign-up/*`, `/api/auth/oauth2/consent`) never emit wildcard CORS, rely on Better Auth's `trustedOrigins` CSRF check (`403` on cross-site `Origin`), and send `X-Frame-Options: DENY` + strict `Content-Security-Policy` (`frame-ancestors 'none'`).
6. **Safe Workers CIMD Fetcher (`src/cimd-fetch.ts`):** Enforces `https:` only, `GET`/`HEAD` only, no URL credentials, and `isPublicRoutableHost` (rejecting loopback, RFC 1918 private IPs, and cloud-metadata `169.254.169.254` before network access). Calls `fetch` with `redirect: "manual"`, refuses all HTTP redirects (`301`, `302`, `303`, `307`, `308`, and any other `3xx != 304`), and allows `304 Not Modified` through so Better Auth's CIMD plugin can revalidate cached documents with `If-None-Match`.

---

## Verification

- **Typecheck (`npm run typecheck`):** `0` errors (`wrangler types && tsc`).
- **Automated Tests (`npm test`):** `5/5` Vitest tests passing in the Cloudflare Workers (`workerd`) runtime:
  1. Unauthenticated `/mcp` returns `401` + RFC 9728 `WWW-Authenticate` discovery; protected-resource metadata, AS metadata (`client_id_metadata_document_supported: true`), and `/login` CSP/clickjacking headers verified.
  2. End-to-end OAuth 2.1 + PKCE (`S256`) sign-up & consent creates isolated personal companies, stores notes under `org:<orgId>:user:<userId>:note:<noteId>`, blocks cross-company and same-company cross-user reads/lists/deletes, allows `list_company_members` for `admin`, returns `403 Forbidden` for `member`, and immediately enforces D1 demotions and removals without token expiry.
  3. Rejects tampered JWTs (`401`), wrong/missing-audience tokens (`401`), unregistered `redirect_uri` values, and cross-site `Origin` login attempts (`403`), while keeping `/mcp` CORS credential-free.
  4. `createSafeCimdFetch` refuses `301`, `302`, `303`, `307`, and `308` redirects, allows `304 Not Modified` with `If-None-Match` / `ETag`, blocks HTTP / credentialed / loopback / private / metadata URLs, and validates ChatGPT's CIMD metadata against `mcp-2026-07-28`.
  5. Same-browser re-authorization pauses at `/consent` (`selectAccount`) instead of silently reusing an older user's cookie/consent, and `Switch Account` signs out cleanly via `/api/auth/sign-out`.
- **Live Deployment & Client Screenshots (`https://learn-mcp-step-04.muhammadhuzaifa.workers.dev/mcp`):**
  - **`claude.png`:** Signed up via OAuth 2.1 + CIMD (`https://claude.ai/oauth/mcp-oauth-client-metadata`), auto-created personal company (`admin` role), created `note_4d3f3960` (*"Friday flour restock"*), listed notes, and called `list_company_members`.
  - **`chatgpt.png`:** Signed in with the same account via OAuth 2.1 + CIMD (`https://chatgpt.com/oauth/client.json`), retrieved the same scoped `note_4d3f3960` via `list_notes` and `get_note`, and verified company membership and `admin` role via `list_company_members`.

---

## How to Run & Deploy

```bash
cd step-04-auth
npx --yes npm@11 install

# Generate / apply D1 schema migrations
npm run db:generate
npm run db:migrate:local
npm run db:migrate:remote

# Typecheck & run workerd tests
npm run typecheck
npm test

# Set production secret & deploy
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

---

## Reflection

- **Learned:** I learned how MCP OAuth 2.1 discovery and CIMD work with Better Auth and Cloudflare D1, how every user belongs to a company with a live D1-checked role (`admin` or `member`), and how prefixing KV keys with `org:<orgId>:user:<userId>:note:<noteId>` keeps each user's notes private.
- **Hard:** Setting up Wrangler secrets and testing two accounts in the same browser was tricky at first because the browser reused my first session cookie and ChatGPT also had my old Step 03 connector turned on; I fixed this by disabling Step 03 in ChatGPT and adding a `Switch Account` step on `/consent` so users always confirm or switch accounts when connecting.
- **Next on my own:** Next I want to learn relational database design, SQL migrations, and the first three normal forms on Neon Postgres for Step 05.
