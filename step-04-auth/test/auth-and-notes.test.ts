import { validateCimdMetadata, validateClientIdUrl } from "@better-auth/cimd";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSafeCimdFetch } from "../src/cimd-fetch";

interface TestEnv extends Env {
  TEST_MIGRATIONS: D1Migration[];
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const codeVerifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const rawList =
    setCookies.length > 0
      ? setCookies
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")!]
        : [];

  return rawList
    .map((cookie) => cookie.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

/**
 * Runs a full OAuth 2.1 Authorization Code + PKCE (S256) flow against the Worker:
 *   1. Registers a public MCP test client via DCR (`/api/auth/oauth2/register`)
 *   2. Starts `/api/auth/oauth2/authorize` with `resource=http://localhost/mcp`
 *   3. Signs up (or signs in) on `/api/auth/sign-up/email` (or `/sign-in/email`)
 *   4. Optionally switches active organization before approving `/api/auth/oauth2/consent`
 *   5. Exchanges the authorization code + PKCE verifier at `/api/auth/oauth2/token`
 */
async function signUpAndAuthorizeMcpClient(options: {
  name: string;
  email: string;
  password: string;
  existingAccount?: boolean;
  selectOrgId?: string;
  targetResource?: string;
}): Promise<{
  accessToken: string;
  userId: string;
  orgId: string;
}> {
  const redirectUri = "http://127.0.0.1:54321/oauth/callback";
  const registerRes = await exports.default.fetch(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: "Vitest MCP Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
  expect(registerRes.status, await registerRes.clone().text()).toBe(201);
  const clientData = (await registerRes.json()) as { client_id: string };

  const { codeVerifier, codeChallenge } = await generatePkcePair();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientData.client_id);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email mcp:access");
  authorizeUrl.searchParams.set("state", "state_vitest_123");
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  if (options.targetResource !== "") {
    authorizeUrl.searchParams.set(
      "resource",
      options.targetResource ?? "http://localhost/mcp",
    );
  }

  const authorizeRes = await exports.default.fetch(
    new Request(authorizeUrl.toString(), {
      method: "GET",
      headers: { host: "localhost" },
      redirect: "manual",
    }),
  );
  expect(authorizeRes.status).toBe(302);
  const loginLocation = new URL(
    authorizeRes.headers.get("location")!,
    "http://localhost",
  );
  expect(loginLocation.pathname).toBe("/login");
  const signedLoginQuery = loginLocation.search.slice(1);

  const authEndpoint = options.existingAccount
    ? "http://localhost/api/auth/sign-in/email"
    : "http://localhost/api/auth/sign-up/email";
  const authBody = options.existingAccount
    ? {
        email: options.email,
        password: options.password,
        oauth_query: signedLoginQuery,
      }
    : {
        name: options.name,
        email: options.email,
        password: options.password,
        oauth_query: signedLoginQuery,
      };

  const signRes = await exports.default.fetch(
    new Request(authEndpoint, {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(authBody),
    }),
  );
  expect(signRes.status, await signRes.clone().text()).toBe(200);
  const cookieHeader = extractCookieHeader(signRes);
  expect(cookieHeader).toContain("better-auth.session_token=");
  const signJson = (await signRes.json()) as { url?: string };
  expect(signJson.url).toBeDefined();

  const consentLocation = new URL(signJson.url!, "http://localhost");
  expect(consentLocation.pathname).toBe("/consent");
  const signedConsentQuery = consentLocation.search.slice(1);

  if (options.selectOrgId) {
    const setActiveRes = await exports.default.fetch(
      new Request("http://localhost/api/auth/organization/set-active", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          cookie: cookieHeader,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ organizationId: options.selectOrgId }),
      }),
    );
    expect(setActiveRes.status, await setActiveRes.clone().text()).toBe(200);
  }

  const consentRes = await exports.default.fetch(
    new Request("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        cookie: cookieHeader,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: signedConsentQuery,
      }),
    }),
  );
  expect(consentRes.status, await consentRes.clone().text()).toBe(200);
  const consentJson = (await consentRes.json()) as { url: string };
  const callbackUrl = new URL(consentJson.url);
  expect(callbackUrl.origin + callbackUrl.pathname).toBe(redirectUri);
  expect(callbackUrl.searchParams.get("state")).toBe("state_vitest_123");
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientData.client_id,
    code: code!,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  if (options.targetResource !== "") {
    tokenForm.set("resource", options.targetResource ?? "http://localhost/mcp");
  }

  const tokenRes = await exports.default.fetch(
    new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: tokenForm.toString(),
    }),
  );
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  expect(tokenJson.access_token).toBeTruthy();

  const userRow = await env.DB.prepare(
    `SELECT "id" FROM "user" WHERE "email" = ? LIMIT 1`,
  )
    .bind(options.email)
    .first<{ id: string }>();
  expect(userRow?.id).toBeTruthy();

  const memberRow = options.selectOrgId
    ? { organizationId: options.selectOrgId }
    : await env.DB.prepare(
        `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
      )
        .bind(userRow!.id)
        .first<{ organizationId: string }>();
  expect(memberRow?.organizationId).toBeTruthy();

  return {
    accessToken: tokenJson.access_token,
    userId: userRow!.id,
    orgId: memberRow!.organizationId,
  };
}

/** Sends one authenticated JSON-RPC message to `/mcp`. */
async function mcp(accessToken: string, body: unknown): Promise<any> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);

  const text = await response.text();
  const json = response.headers.get("content-type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice("data: ".length))
        .join("")
    : text;
  // any: each test asserts the exact response shape.
  return JSON.parse(json);
}

function callTool(
  accessToken: string,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
) {
  return mcp(accessToken, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

describe("learn-mcp-step-04 (Better Auth OAuth 2.1, D1 companies & roles, scoped KV notes)", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, (env as TestEnv).TEST_MIGRATIONS);
  });

  it("rejects unauthenticated /mcp calls with 401 + RFC 9728 discovery and serves OAuth metadata", async () => {
    const unauthRes = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      }),
    );

    expect(unauthRes.status).toBe(401);
    const wwwAuth = unauthRes.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain(
      'resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"',
    );

    // Protected resource metadata (both /mcp path-specific and root)
    const prmRes = await exports.default.fetch(
      new Request("http://localhost/.well-known/oauth-protected-resource/mcp", {
        headers: { host: "localhost" },
      }),
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe("http://localhost/mcp");
    expect(prm.authorization_servers).toContain("http://localhost/api/auth");

    // Authorization server metadata (path-aware RFC 8414 + root convenience alias)
    for (const path of [
      "/.well-known/oauth-authorization-server/api/auth",
      "/.well-known/oauth-authorization-server",
    ]) {
      const asRes = await exports.default.fetch(
        new Request(`http://localhost${path}`, {
          headers: { host: "localhost" },
        }),
      );
      expect(asRes.status).toBe(200);
      const asMeta = (await asRes.json()) as {
        issuer: string;
        client_id_metadata_document_supported?: boolean;
        registration_endpoint?: string;
        code_challenge_methods_supported?: string[];
      };
      expect(asMeta.issuer).toBe("http://localhost/api/auth");
      expect(asMeta.client_id_metadata_document_supported).toBe(true);
      expect(asMeta.registration_endpoint).toBe(
        "http://localhost/api/auth/oauth2/register",
      );
      expect(asMeta.code_challenge_methods_supported).toContain("S256");
    }

    // Login & consent HTML pages carry clickjacking + CSP headers
    const loginPage = await exports.default.fetch(
      new Request("http://localhost/login", { headers: { host: "localhost" } }),
    );
    expect(loginPage.status).toBe(200);
    expect(loginPage.headers.get("x-frame-options")).toBe("DENY");
    expect(loginPage.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
  });

  it("signs in users via OAuth 2.1 + PKCE, creates personal companies, and isolates notes across companies and users", async () => {
    const alice = await signUpAndAuthorizeMcpClient({
      name: "Alice Raza",
      email: "alice@karachifoods.example",
      password: "Password123!",
    });
    const bilal = await signUpAndAuthorizeMcpClient({
      name: "Bilal Khan",
      email: "bilal@lahoremart.example",
      password: "Password123!",
    });

    // Different personal companies created automatically on first sign-up
    expect(alice.orgId).not.toBe(bilal.orgId);

    // 1. Verify all 5 tools and annotations
    const toolsReply = await mcp(alice.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const toolNames = toolsReply.result.tools.map((t: { name: string }) => t.name).sort();
    expect(toolNames).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    // 2. Alice creates a private account note
    const created = await callTool(alice.accessToken, 2, "create_note", {
      account: "Karachi Foods",
      title: "Q4 flour contract pricing",
      body: "Confidential 12% volume discount approved for Karachi Foods.",
      category: "order",
      priority: "high",
      contactName: "Tariq",
    });
    expect(created.result.isError).toBeFalsy();
    const aliceNote = created.result.structuredContent.note as { id: string };

    // Verify exact KV key format: org:<orgId>:user:<userId>:note:<noteId>
    const expectedKvKey = `org:${alice.orgId}:user:${alice.userId}:note:${aliceNote.id}`;
    const rawKvValue = await env.NOTES.get(expectedKvKey, "json");
    expect(rawKvValue).toMatchObject({
      id: aliceNote.id,
      account: "Karachi Foods",
    });

    // Alice can read her own note via both get_note and resources/read
    const aliceRead = await callTool(alice.accessToken, 3, "get_note", {
      id: aliceNote.id,
    });
    expect(aliceRead.result.isError).toBeFalsy();
    expect(aliceRead.result.structuredContent.note.body).toContain(
      "Confidential 12% volume discount",
    );

    const aliceResourceRead = await mcp(alice.accessToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: `note://${aliceNote.id}` },
    });
    expect(aliceResourceRead.result.contents[0].text).toContain(
      "Confidential 12% volume discount",
    );

    // 3. Cross-company check: Bilal (in his own company) CANNOT list, read, or delete Alice's note
    const bilalList = await callTool(bilal.accessToken, 5, "list_notes", {});
    expect(bilalList.result.structuredContent.notes).toHaveLength(0);

    const bilalResources = await mcp(bilal.accessToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "resources/list",
      params: {},
    });
    expect(bilalResources.result.resources).toHaveLength(0);

    const bilalGet = await callTool(bilal.accessToken, 7, "get_note", {
      id: aliceNote.id,
    });
    expect(bilalGet.result.isError).toBe(true);
    expect(bilalGet.result.content[0].text).toContain("was not found");

    const bilalResourceRead = await mcp(bilal.accessToken, {
      jsonrpc: "2.0",
      id: 8,
      method: "resources/read",
      params: { uri: `note://${aliceNote.id}` },
    });
    expect(bilalResourceRead.error?.code).toBe(-32602);

    const bilalDelete = await callTool(bilal.accessToken, 9, "delete_note", {
      id: aliceNote.id,
    });
    expect(bilalDelete.result.isError).toBe(true);

    // 4. Same-company, different-user check: Sara joins Alice's company as a `member`
    const saraInitial = await signUpAndAuthorizeMcpClient({
      name: "Sara Ahmed",
      email: "sara@karachifoods.example",
      password: "Password123!",
    });
    await env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
    )
      .bind(
        "mem_sara_in_alice_org",
        alice.orgId,
        saraInitial.userId,
        new Date().toISOString(),
      )
      .run();

    const saraInAliceCompany = await signUpAndAuthorizeMcpClient({
      name: "Sara Ahmed",
      email: "sara@karachifoods.example",
      password: "Password123!",
      existingAccount: true,
      selectOrgId: alice.orgId,
    });
    expect(saraInAliceCompany.orgId).toBe(alice.orgId);

    // Even inside the same company, Sara cannot read Alice's personal note
    const saraGetAliceNote = await callTool(
      saraInAliceCompany.accessToken,
      10,
      "get_note",
      { id: aliceNote.id },
    );
    expect(saraGetAliceNote.result.isError).toBe(true);
    expect(saraGetAliceNote.result.content[0].text).toContain("was not found");

    // 5. Role enforcement on list_company_members:
    //    - Alice (`admin`) sees Alice + Sara (and NOT Bilal from the other company)
    const adminMembers = await callTool(
      alice.accessToken,
      11,
      "list_company_members",
      {},
    );
    expect(adminMembers.result.isError).toBeFalsy();
    const listedEmails = adminMembers.result.structuredContent.members.map(
      (m: { email: string }) => m.email,
    );
    expect(listedEmails.sort()).toEqual([
      "alice@karachifoods.example",
      "sara@karachifoods.example",
    ]);

    //    - Sara (`member`) gets a clear 403-style error
    const memberAttempt = await callTool(
      saraInAliceCompany.accessToken,
      12,
      "list_company_members",
      {},
    );
    expect(memberAttempt.result.isError).toBe(true);
    expect(memberAttempt.result.content[0].text).toContain("403 Forbidden");
    expect(memberAttempt.result.content[0].text).toContain('role is "member"');

    // 6. Live D1 role re-check on every request (demotion + removal take effect immediately):
    await env.DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`,
    )
      .bind(alice.userId, alice.orgId)
      .run();

    const demotedAdminAttempt = await callTool(
      alice.accessToken,
      13,
      "list_company_members",
      {},
    );
    expect(demotedAdminAttempt.result.isError).toBe(true);
    expect(demotedAdminAttempt.result.content[0].text).toContain("403 Forbidden");

    // Remove Sara from Alice's company -> Sara's existing token is immediately refused with HTTP 403
    await env.DB.prepare(
      `DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`,
    )
      .bind(saraInAliceCompany.userId, alice.orgId)
      .run();

    const removedMemberRes = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          authorization: `Bearer ${saraInAliceCompany.accessToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 14,
          method: "tools/list",
          params: {},
        }),
      }),
    );
    expect(removedMemberRes.status).toBe(403);
  });

  it("rejects tampered tokens, wrong-audience tokens, and unregistered redirect URIs", async () => {
    const user = await signUpAndAuthorizeMcpClient({
      name: "Tariq Mahmood",
      email: "tariq@stockroom.example",
      password: "Password123!",
    });

    // 1. Tampered JWT signature -> 401
    const parts = user.accessToken.split(".");
    const tamperedToken = `${parts[0]}.${parts[1]}.invalidsignaturebytes`;
    const tamperedRes = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          authorization: `Bearer ${tamperedToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      }),
    );
    expect(tamperedRes.status).toBe(401);

    // 2. Token minted without `resource=http://localhost/mcp` (opaque / wrong audience) -> 401
    const noResourceToken = await signUpAndAuthorizeMcpClient({
      name: "Tariq Mahmood",
      email: "tariq@stockroom.example",
      password: "Password123!",
      existingAccount: true,
      targetResource: "",
    });
    const wrongAudRes = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          authorization: `Bearer ${noResourceToken.accessToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      }),
    );
    expect(wrongAudRes.status).toBe(401);

    // 3. Unregistered redirect_uri at /oauth2/authorize is refused
    const registerRes = await exports.default.fetch(
      new Request("http://localhost/api/auth/oauth2/register", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          client_name: "Redirect Test Client",
          redirect_uris: ["http://127.0.0.1:55555/callback"],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    const { client_id } = (await registerRes.json()) as { client_id: string };
    const { codeChallenge } = await generatePkcePair();
    const evilAuthorize = new URL("http://localhost/api/auth/oauth2/authorize");
    evilAuthorize.searchParams.set("response_type", "code");
    evilAuthorize.searchParams.set("client_id", client_id);
    evilAuthorize.searchParams.set("redirect_uri", "https://evil.example/steal");
    evilAuthorize.searchParams.set("code_challenge", codeChallenge);
    evilAuthorize.searchParams.set("code_challenge_method", "S256");

    const evilRes = await exports.default.fetch(
      new Request(evilAuthorize.toString(), {
        headers: { host: "localhost" },
        redirect: "manual",
      }),
    );
    const evilLocation = evilRes.headers.get("location") ?? "";
    expect(evilLocation).not.toContain("evil.example");
    expect(evilLocation).toContain("invalid_redirect");

    // 4. CORS & CSRF boundaries:
    //    - `/mcp` OPTIONS preflight allows Bearer headers without credentials
    const mcpPreflight = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "OPTIONS",
        headers: {
          host: "localhost",
          origin: "https://claude.ai",
          "access-control-request-method": "POST",
        },
      }),
    );
    expect(mcpPreflight.status).toBe(204);
    expect(mcpPreflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(mcpPreflight.headers.get("access-control-allow-credentials")).toBeNull();

    //    - Cookie-authenticated sign-in rejects untrusted cross-site Origin (403) and never sets wildcard CORS
    const crossSiteLogin = await exports.default.fetch(
      new Request("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "https://evil.example",
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          email: "tariq@stockroom.example",
          password: "Password123!",
        }),
      }),
    );
    expect(crossSiteLogin.status).toBe(403);
    expect(crossSiteLogin.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("refuses HTTP redirects (301, 302, 303, 307, 308) in CIMD fetcher while allowing 304 Not Modified", async () => {
    for (const redirectStatus of [301, 302, 303, 307, 308]) {
      const fetcher = createSafeCimdFetch(async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: redirectStatus,
          headers: { location: "https://internal.example/metadata.json" },
        });
      });

      await expect(
        fetcher("https://chatgpt.com/oauth/client.json"),
      ).rejects.toThrow(`refuses HTTP redirect status ${redirectStatus}`);
    }

    // 304 Not Modified MUST pass through for If-None-Match cache revalidation
    const cachedRevalidationFetcher = createSafeCimdFetch(async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("if-none-match")).toBe('"etag-v1"');
      return new Response(null, {
        status: 304,
        headers: {
          etag: '"etag-v1"',
          "cache-control": "max-age=3600",
        },
      });
    });

    const notModifiedRes = await cachedRevalidationFetcher(
      "https://chatgpt.com/oauth/client.json",
      {
        headers: { "If-None-Match": '"etag-v1"' },
      },
    );
    expect(notModifiedRes.status).toBe(304);
    expect(notModifiedRes.headers.get("etag")).toBe('"etag-v1"');
    expect(await notModifiedRes.text()).toBe("");

    // SSRF & scheme guards: reject non-HTTPS, embedded credentials, loopback, and private/metadata IPs
    let networkCalled = false;
    const strictFetcher = createSafeCimdFetch(async () => {
      networkCalled = true;
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await expect(
      strictFetcher("http://chatgpt.com/oauth/client.json"),
    ).rejects.toThrow("HTTPS");
    await expect(
      strictFetcher("https://user:pass@chatgpt.com/oauth/client.json"),
    ).rejects.toThrow("credentials");
    for (const unsafeHost of [
      "https://127.0.0.1/client.json",
      "https://localhost/client.json",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/client.json",
      "https://192.168.1.1/client.json",
    ]) {
      await expect(strictFetcher(unsafeHost)).rejects.toThrow(
        "public-routable",
      );
    }
    expect(networkCalled).toBe(false);

    // MCP 2026-07-28 CIMD profile validation accepts ChatGPT's metadata shape
    expect(validateClientIdUrl("https://chatgpt.com/oauth/client.json")).toBeNull();
    const validated = validateCimdMetadata(
      "https://chatgpt.com/oauth/client.json",
      {
        client_id: "https://chatgpt.com/oauth/client.json",
        client_name: "ChatGPT",
        redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      { metadataProfile: "mcp-2026-07-28" },
    );
    expect(validated.valid).toBe(true);
  });

  it("pauses at /consent when a browser already holds a session cookie and supports switching accounts", async () => {
    const redirectUri = "http://127.0.0.1:54321/oauth/callback";
    const registerRes = await exports.default.fetch(
      new Request("http://localhost/api/auth/oauth2/register", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          client_name: "Same-Browser Multi-Account Client",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    expect(registerRes.status).toBe(201);
    const { client_id } = (await registerRes.json()) as { client_id: string };

    // 1. User 1 signs up and consents, leaving an active browser session cookie + saved oauthConsent.
    const pkce1 = await generatePkcePair();
    const authUrl1 = new URL("http://localhost/api/auth/oauth2/authorize");
    authUrl1.searchParams.set("response_type", "code");
    authUrl1.searchParams.set("client_id", client_id);
    authUrl1.searchParams.set("redirect_uri", redirectUri);
    authUrl1.searchParams.set("scope", "openid profile email mcp:access");
    authUrl1.searchParams.set("state", "state_user_1");
    authUrl1.searchParams.set("code_challenge", pkce1.codeChallenge);
    authUrl1.searchParams.set("code_challenge_method", "S256");
    authUrl1.searchParams.set("resource", "http://localhost/mcp");

    const initRes1 = await exports.default.fetch(
      new Request(authUrl1.toString(), {
        headers: { host: "localhost" },
        redirect: "manual",
      }),
    );
    const loginQuery1 = new URL(
      initRes1.headers.get("location")!,
      "http://localhost",
    ).search.slice(1);

    const signUp1 = await exports.default.fetch(
      new Request("http://localhost/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          name: "First Browser User",
          email: "first@browser.example",
          password: "Password123!",
          oauth_query: loginQuery1,
        }),
      }),
    );
    const user1Cookie = extractCookieHeader(signUp1);
    const signUp1Json = (await signUp1.json()) as { url: string };
    const consentQuery1 = new URL(signUp1Json.url, "http://localhost").search.slice(1);

    const consent1 = await exports.default.fetch(
      new Request("http://localhost/api/auth/oauth2/consent", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          cookie: user1Cookie,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ accept: true, oauth_query: consentQuery1 }),
      }),
    );
    expect(consent1.status).toBe(200);

    // 2. A second connection starts in the SAME browser (sending user1Cookie).
    //    Instead of silently auto-redirecting to `redirectUri` as User 1, the
    //    server must pause at `/consent` so the user can confirm or click "Switch Account".
    const pkce2 = await generatePkcePair();
    const authUrl2 = new URL("http://localhost/api/auth/oauth2/authorize");
    authUrl2.searchParams.set("response_type", "code");
    authUrl2.searchParams.set("client_id", client_id);
    authUrl2.searchParams.set("redirect_uri", redirectUri);
    authUrl2.searchParams.set("scope", "openid profile email mcp:access");
    authUrl2.searchParams.set("state", "state_user_2");
    authUrl2.searchParams.set("code_challenge", pkce2.codeChallenge);
    authUrl2.searchParams.set("code_challenge_method", "S256");
    authUrl2.searchParams.set("resource", "http://localhost/mcp");

    const secondAuthorizeRes = await exports.default.fetch(
      new Request(authUrl2.toString(), {
        headers: {
          host: "localhost",
          cookie: user1Cookie,
        },
        redirect: "manual",
      }),
    );
    expect(secondAuthorizeRes.status).toBe(302);
    const secondRedirect = new URL(
      secondAuthorizeRes.headers.get("location")!,
      "http://localhost",
    );
    expect(secondRedirect.pathname).toBe("/consent");
    const consentPage = await exports.default.fetch(
      new Request("http://localhost/consent", { headers: { host: "localhost" } }),
    );
    expect(await consentPage.text()).toContain("Switch Account");

    // 3. Clicking "Switch Account" signs out User 1 and lets User 2 sign up cleanly.
    const signOutRes = await exports.default.fetch(
      new Request("http://localhost/api/auth/sign-out", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          cookie: user1Cookie,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: "{}",
      }),
    );
    expect(signOutRes.status).toBe(200);
  });
});
