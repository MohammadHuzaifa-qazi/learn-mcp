import type { Client } from "pg";

export const DEMO_ORG_ID = "org_demo_stockroom";

export interface SqlMigrationInput {
  filename: string;
  sql: string;
}

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
}

export interface SeedCompanyResult {
  orgId: string;
  flatSalesRows: number;
  categories: number;
  customers: number;
  products: number;
  orders: number;
  orderItems: number;
}

async function sha256Hex(content: string): Promise<string> {
  // Normalize CRLF -> LF so checksums match identically across Windows, macOS, and Linux.
  const normalized = content.replace(/\r\n/g, "\n");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(normalized),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Applies numbered SQL files in lexicographical order and records every applied
 * migration in `public.schema_migrations`.
 *
 * Why an in-project runner instead of an ORM:
 * 1. Every DDL statement, constraint, normal-form transformation, and (from Step 06)
 *    row-level security policy stays plain, readable SQL in `db/migrations/`.
 * 2. Each migration executes inside `BEGIN ... COMMIT` so a failed statement rolls
 *    back cleanly without leaving half-created tables.
 * 3. Already-applied files have their SHA-256 checksum verified so editing an old
 *    migration in place fails loudly instead of letting environments drift.
 */
export async function applySqlMigrations(
  client: Client,
  migrations: SqlMigrationInput[],
): Promise<MigrationRunResult> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const existingRes = await client.query<{
    filename: string;
    checksum: string;
  }>(`SELECT filename, checksum FROM public.schema_migrations ORDER BY filename ASC`);

  const appliedMap = new Map<string, string>(
    existingRes.rows.map((row) => [row.filename, row.checksum]),
  );

  const sorted = [...migrations].sort((a, b) =>
    a.filename.localeCompare(b.filename),
  );

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of sorted) {
    const checksum = await sha256Hex(migration.sql);
    const recordedChecksum = appliedMap.get(migration.filename);

    if (recordedChecksum !== undefined) {
      if (recordedChecksum !== checksum) {
        throw new Error(
          `Migration "${migration.filename}" was modified after being applied ` +
            `(recorded checksum ${recordedChecksum.slice(0, 12)}…, current ${checksum.slice(0, 12)}…). ` +
            `Never edit an applied migration in place — add a new numbered migration instead.`,
        );
      }
      skipped.push(migration.filename);
      continue;
    }

    await client.query("BEGIN");
    try {
      await client.query(migration.sql);
      await client.query(
        `INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)`,
        [migration.filename, checksum],
      );
      await client.query("COMMIT");
      applied.push(migration.filename);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  }

  return { applied, skipped };
}

/**
 * Copies the canonical `org_demo_stockroom` dataset (both `staging.flat_sales` and
 * the 3NF `public` tables) into `targetOrgId` idempotently inside one transaction,
 * so a signed-in user's company can explore `describe_schema`,
 * `answer_business_question`, and `compare_designs` with realistic data while
 * remaining strictly isolated from every other company.
 */
export async function seedCompanyFromDemo(
  client: Client,
  targetOrgId: string,
): Promise<SeedCompanyResult> {
  const orgId = targetOrgId.trim();
  if (!orgId) {
    throw new Error("Target orgId must be a non-empty string.");
  }
  if (orgId === DEMO_ORG_ID) {
    throw new Error(
      `Refusing to overwrite canonical template company "${DEMO_ORG_ID}". Pass your signed-in company's org_id instead.`,
    );
  }

  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, sheet_row_id, order_code, order_date, order_status,
         customer_code, customer_name, customer_email, customer_city,
         product_skus, product_names, category_codes, category_names, category_tax_rates,
         quantities, unit_prices
       )
       SELECT
         $1, sheet_row_id, order_code, order_date, order_status,
         customer_code, customer_name, customer_email, customer_city,
         product_skus, product_names, category_codes, category_names, category_tax_rates,
         quantities, unit_prices
       FROM staging.flat_sales
       WHERE org_id = $2
       ON CONFLICT (org_id, sheet_row_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
       SELECT $1, category_id, name, tax_rate_pct
       FROM public.categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city, created_at)
       SELECT $1, customer_id, name, email, city, created_at
       FROM public.customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, active)
       SELECT $1, product_id, sku, name, category_id, catalog_price, active
       FROM public.products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, created_at)
       SELECT $1, order_id, customer_id, order_date, status, created_at
       FROM public.orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, order_id, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const counts = await client.query<{
      flat_sales: string;
      categories: string;
      customers: string;
      products: string;
      orders: string;
      order_items: string;
    }>(
      `SELECT
         (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS flat_sales,
         (SELECT count(*) FROM public.categories WHERE org_id = $1) AS categories,
         (SELECT count(*) FROM public.customers WHERE org_id = $1) AS customers,
         (SELECT count(*) FROM public.products WHERE org_id = $1) AS products,
         (SELECT count(*) FROM public.orders WHERE org_id = $1) AS orders,
         (SELECT count(*) FROM public.order_items WHERE org_id = $1) AS order_items`,
      [orgId],
    );

    await client.query("COMMIT");

    const row = counts.rows[0]!;
    return {
      orgId,
      flatSalesRows: Number(row.flat_sales),
      categories: Number(row.categories),
      customers: Number(row.customers),
      products: Number(row.products),
      orders: Number(row.orders),
      orderItems: Number(row.order_items),
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
