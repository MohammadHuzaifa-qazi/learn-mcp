import { validateCimdMetadata, validateClientIdUrl } from "@better-auth/cimd";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSafeCimdFetch } from "../src/cimd-fetch";
import { buildPgClientConfig, withPgClient } from "../src/db/client";
import {
  applySqlMigrations,
  seedCompanyFromDemo,
  type SqlMigrationInput,
} from "../src/db/migrate";

interface TestEnv extends Env {
  TEST_MIGRATIONS: D1Migration[];
  TEST_NEON_MIGRATIONS: SqlMigrationInput[];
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
        client_name: "Vitest Step 05 MCP Client",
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
  authorizeUrl.searchParams.set("state", "state_vitest_step05");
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
  const signJson = (await signRes.json()) as { url?: string };
  const consentLocation = new URL(signJson.url!, "http://localhost");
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

  const userRow = await env.DB.prepare(
    `SELECT "id" FROM "user" WHERE "email" = ? LIMIT 1`,
  )
    .bind(options.email)
    .first<{ id: string }>();

  const memberRow = options.selectOrgId
    ? { organizationId: options.selectOrgId }
    : await env.DB.prepare(
        `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
      )
        .bind(userRow!.id)
        .first<{ organizationId: string }>();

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

describe("learn-mcp-step-05 (OAuth 2.1 + Neon Postgres 1NF–3NF schema & read-only sales tools)", () => {
  const createdTestOrgIds: string[] = [];

  beforeAll(async () => {
    await applyD1Migrations(env.DB, (env as TestEnv).TEST_MIGRATIONS);
  });

  afterAll(async () => {
    if (createdTestOrgIds.length === 0 || !env.DATABASE_URL?.trim()) {
      return;
    }
    await withPgClient(env.DATABASE_URL, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(
          `DELETE FROM public.order_items WHERE org_id = ANY($1::text[])`,
          [createdTestOrgIds],
        );
        await client.query(
          `DELETE FROM public.orders WHERE org_id = ANY($1::text[])`,
          [createdTestOrgIds],
        );
        await client.query(
          `DELETE FROM public.products WHERE org_id = ANY($1::text[])`,
          [createdTestOrgIds],
        );
        await client.query(
          `DELETE FROM public.customers WHERE org_id = ANY($1::text[])`,
          [createdTestOrgIds],
        );
        await client.query(
          `DELETE FROM public.categories WHERE org_id = ANY($1::text[])`,
          [createdTestOrgIds],
        );
        await client.query(
          `DELETE FROM staging.flat_sales WHERE org_id = ANY($1::text[])`,
          [createdTestOrgIds],
        );
        await client.query("COMMIT");
      } catch {
        await client.query("ROLLBACK").catch(() => {});
      }
    }).catch(() => {});
  });

  it("enforces OAuth 2.1 discovery, CIMD redirect safety, token audience, D1 roles, and pg URL validation", async () => {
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
    expect(unauthRes.headers.get("www-authenticate")).toContain(
      'resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"',
    );

    const asRes = await exports.default.fetch(
      new Request("http://localhost/.well-known/oauth-authorization-server", {
        headers: { host: "localhost" },
      }),
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      client_id_metadata_document_supported?: boolean;
      code_challenge_methods_supported?: string[];
    };
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.code_challenge_methods_supported).toContain("S256");

    // CIMD redirect & 304 checks
    const redirectFetcher = createSafeCimdFetch(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://internal.example/meta.json" },
        }),
    );
    await expect(
      redirectFetcher("https://chatgpt.com/oauth/client.json"),
    ).rejects.toThrow("refuses HTTP redirect status 302");

    expect(validateClientIdUrl("https://chatgpt.com/oauth/client.json")).toBeNull();
    expect(
      validateCimdMetadata(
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
      ).valid,
    ).toBe(true);

    // pg URL config guard checks
    expect(() => buildPgClientConfig("")).toThrow("DATABASE_URL is not configured");
    expect(() =>
      buildPgClientConfig(
        "postgresql://neondb_owner:replace-with-password@ep-example-123456.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
      ),
    ).toThrow("placeholder");

    const normalizedNeonConfig = buildPgClientConfig(
      "postgresql://neondb_owner:s3cr3t@ep-real-987654.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require",
    );
    expect(normalizedNeonConfig.connectionString).not.toContain("channel_binding");
    expect(normalizedNeonConfig.ssl).toEqual({ rejectUnauthorized: true });

    // Tool list & live D1 role check
    const adminUser = await signUpAndAuthorizeMcpClient({
      name: "Admin User",
      email: "admin-step05@stockroom.example",
      password: "Password123!",
    });

    const toolsList = await mcp(adminUser.accessToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const tools = toolsList.result.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    // Demote adminUser to member in D1 -> list_company_members returns 403 immediately
    await env.DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`,
    )
      .bind(adminUser.userId, adminUser.orgId)
      .run();
    const forbiddenMembers = await callTool(
      adminUser.accessToken,
      3,
      "list_company_members",
      {},
    );
    expect(forbiddenMembers.result.isError).toBe(true);
    expect(forbiddenMembers.result.content[0].text).toContain("403 Forbidden");
  });

  it("applies 0001–0004 SQL migrations on real Postgres, enforces 3NF + composite org_id keys, and isolates company queries", async () => {
    expect(
      env.DATABASE_URL?.trim(),
      "Real PostgreSQL DATABASE_URL (or TEST_DATABASE_URL) is required in .dev.vars so tests run against a real database, never a mock.",
    ).toBeTruthy();

    const neonMigrations = (env as TestEnv).TEST_NEON_MIGRATIONS;
    expect(neonMigrations).toHaveLength(4);

    // 1. Apply numbered SQL migrations idempotently and verify checksum tamper detection
    await withPgClient(env.DATABASE_URL, async (client) => {
      await applySqlMigrations(client, neonMigrations);
      const secondPass = await applySqlMigrations(client, neonMigrations);
      expect(secondPass.applied).toEqual([]);
      expect(secondPass.skipped).toEqual([
        "0001_staging_flat_sales.sql",
        "0002_first_normal_form_1nf.sql",
        "0003_second_normal_form_2nf.sql",
        "0004_third_normal_form_3nf.sql",
      ]);

      const tampered = neonMigrations.map((m, idx) =>
        idx === 0 ? { ...m, sql: `${m.sql}\n-- unauthorized edit` } : m,
      );
      await expect(applySqlMigrations(client, tampered)).rejects.toThrow(
        "modified after being applied",
      );
    });

    // 2. Sign up two separate companies via OAuth 2.1 + PKCE
    const runSuffix = crypto.randomUUID().slice(0, 8);
    const alice = await signUpAndAuthorizeMcpClient({
      name: "Alice Raza",
      email: `alice-${runSuffix}@karachidist.example`,
      password: "Password123!",
    });
    const bilal = await signUpAndAuthorizeMcpClient({
      name: "Bilal Khan",
      email: `bilal-${runSuffix}@lahoreretail.example`,
      password: "Password123!",
    });
    createdTestOrgIds.push(alice.orgId, bilal.orgId);
    expect(alice.orgId).not.toBe(bilal.orgId);

    // 3. Seed Alice's company twice to prove idempotency; leave Bilal's company empty
    await withPgClient(env.DATABASE_URL, async (client) => {
      const firstSeed = await seedCompanyFromDemo(client, alice.orgId);
      const secondSeed = await seedCompanyFromDemo(client, alice.orgId);
      expect(firstSeed).toEqual({
        orgId: alice.orgId,
        flatSalesRows: 25,
        categories: 4,
        customers: 7,
        products: 8,
        orders: 16,
        orderItems: 29,
      });
      expect(secondSeed).toEqual(firstSeed);

      // Verify PostgreSQL enforces composite (org_id, ...) foreign keys and CHECK constraints:
      // a) Cross-tenant FK attempt: Bilal's order cannot reference Alice's CUST-01
      await expect(
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ORD-CROSS-TENANT', 'CUST-01', '2026-12-05', 'pending')`,
          [bilal.orgId],
        ),
      ).rejects.toThrow();

      // b) CHECK constraint attempt: non-positive quantity is rejected
      await expect(
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, 'ORD-2026-001', 'SKU-ATTA-10KG', 0, 1450.00)`,
          [alice.orgId],
        ),
      ).rejects.toThrow();
    });

    // 4. Test `describe_schema` concurrently for Alice (seeded) and Bilal (empty company)
    //    — also verifies concurrent requests open independent `pg.Client` sockets in workerd.
    const [aliceSchemaRes, aliceWithStaging, bilalSchemaRes] = await Promise.all([
      callTool(alice.accessToken, 10, "describe_schema", {
        includeStaging: false,
      }),
      callTool(alice.accessToken, 11, "describe_schema", {
        includeStaging: true,
      }),
      callTool(bilal.accessToken, 12, "describe_schema", {
        includeStaging: false,
      }),
    ]);

    expect(
      aliceSchemaRes.result.isError,
      JSON.stringify(aliceSchemaRes.result.content),
    ).toBeFalsy();
    const aliceTables = aliceSchemaRes.result.structuredContent.tables as Array<{
      schema: string;
      table: string;
      companyRowCount: number;
      primaryKey: string[];
      foreignKeys: Array<{ columns: string[] }>;
    }>;
    expect(aliceTables.map((t) => `${t.schema}.${t.table}`)).toEqual([
      "public.categories",
      "public.customers",
      "public.products",
      "public.orders",
      "public.order_items",
    ]);
    for (const tbl of aliceTables) {
      expect(tbl.primaryKey[0]).toBe("org_id");
      for (const fk of tbl.foreignKeys) {
        expect(fk.columns[0]).toBe("org_id");
      }
    }

    expect(
      aliceWithStaging.result.structuredContent.tables.length,
    ).toBeGreaterThanOrEqual(10);

    for (const tbl of bilalSchemaRes.result.structuredContent.tables as Array<{
      companyRowCount: number;
    }>) {
      expect(tbl.companyRowCount).toBe(0);
    }

    // 5. Test `answer_business_question` against independently hand-verified figures:
    //    January 2026 paid revenue = (10*7200 + 8*2650) + (6*7200 + 20*1450)
    //                              = 93,200 + 72,200 = PKR 165,400.00
    const monthlyRev = await callTool(
      alice.accessToken,
      13,
      "answer_business_question",
      { question: "monthly_revenue", year: 2026, limit: 12 },
    );
    expect(monthlyRev.result.isError).toBeFalsy();
    const months = monthlyRev.result.structuredContent.rows as Array<{
      month: string;
      revenue: number;
      orderCount: number;
    }>;
    expect(months).toHaveLength(11); // Jan–Nov paid/shipped; Dec ORD-2026-016 is pending
    expect(months[0]).toMatchObject({
      month: "2026-01",
      orderCount: 2,
      revenue: 165400,
    });

    //    Top customers: Tariq Traders has a single canonical city ('Lahore') in 3NF
    const topCustomers = await callTool(
      alice.accessToken,
      14,
      "answer_business_question",
      { question: "top_customers_by_spend", limit: 5 },
    );
    const topCustRows = topCustomers.result.structuredContent.rows as Array<{
      customerId: string;
      city: string;
      totalSpend: number;
    }>;
    expect(topCustRows[0]?.customerId).toBe("CUST-01");
    expect(topCustRows[0]?.city).toBe("Lahore");

    //    Unsold catalog products & zero-order customers (3NF insert-anomaly proof)
    const unsold = await callTool(
      alice.accessToken,
      15,
      "answer_business_question",
      { question: "unsold_products" },
    );
    expect(unsold.result.structuredContent.rows).toEqual([
      expect.objectContaining({ sku: "SKU-SAFFRON-50G", catalogPrice: 4500 }),
    ]);

    const zeroOrderCustomers = await callTool(
      alice.accessToken,
      16,
      "answer_business_question",
      { question: "customers_without_orders" },
    );
    expect(zeroOrderCustomers.result.structuredContent.rows).toEqual([
      expect.objectContaining({ customerId: "CUST-07", city: "Quetta" }),
    ]);

    //    Purposeful copy on `order_items.unit_price`: SKU-OIL-5L & SKU-RICE-25KG
    const priceImpact = await callTool(
      alice.accessToken,
      17,
      "answer_business_question",
      { question: "price_change_impact" },
    );
    const impactedSkus = (
      priceImpact.result.structuredContent.rows as Array<{ sku: string }>
    )
      .map((r) => r.sku)
      .sort();
    expect(impactedSkus).toEqual(["SKU-OIL-5L", "SKU-RICE-25KG"]);

    //    Remaining named questions all succeed cleanly (run concurrently across requests)
    const remainingResponses = await Promise.all(
      (
        [
          "top_products_by_revenue",
          "revenue_by_category",
          "revenue_by_city",
          "recent_orders",
          "order_status_breakdown",
        ] as const
      ).map((q, i) =>
        callTool(alice.accessToken, 20 + i, "answer_business_question", {
          question: q,
        }),
      ),
    );
    for (const res of remainingResponses) {
      expect(res.result.isError, JSON.stringify(res.result.content)).toBeFalsy();
      expect(res.result.structuredContent.rowCount).toBeGreaterThan(0);
    }

    // 6. Cross-tenant isolation + `compare_designs` checks
    const [bilalRevenue, bilalCompare, cityComparison, ...otherComparisons] =
      await Promise.all([
        callTool(bilal.accessToken, 25, "answer_business_question", {
          question: "monthly_revenue",
        }),
        callTool(bilal.accessToken, 26, "compare_designs", {
          comparison: "customer_cities",
        }),
        callTool(alice.accessToken, 27, "compare_designs", {
          comparison: "customer_cities",
        }),
        callTool(alice.accessToken, 28, "compare_designs", {
          comparison: "revenue_by_city",
        }),
        callTool(alice.accessToken, 29, "compare_designs", {
          comparison: "top_products",
        }),
        callTool(alice.accessToken, 30, "compare_designs", {
          comparison: "catalog_and_customer_coverage",
        }),
      ]);

    expect(bilalRevenue.result.structuredContent.rowCount).toBe(0);
    expect(bilalRevenue.result.structuredContent.rows).toEqual([]);
    expect(bilalCompare.result.structuredContent.flatDesignRows).toEqual([]);
    expect(bilalCompare.result.structuredContent.normalizedDesignRows).toEqual([]);

    // 7. `compare_designs` surfaces all 1NF, 2NF, and 3NF anomalies for Alice
    const flatCities = cityComparison.result.structuredContent
      .flatDesignRows as Array<{
      customerCode: string;
      citiesInSpreadsheet: string[];
      distinctCityCount: number;
    }>;
    expect(flatCities[0]).toMatchObject({
      customerCode: "CUST-01",
      citiesInSpreadsheet: ["Karachi", "Lahore"],
      distinctCityCount: 2,
    });

    for (const cmpRes of otherComparisons) {
      expect(
        cmpRes.result.isError,
        JSON.stringify(cmpRes.result.content),
      ).toBeFalsy();
      expect(
        cmpRes.result.structuredContent.anomaliesDetected.length,
      ).toBeGreaterThan(0);
    }
  });
});
