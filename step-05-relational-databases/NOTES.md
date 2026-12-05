# Step 05 Notes: Relational Databases and Normal Forms with Neon

**Live MCP URL:** https://learn-mcp-step-05.muhammadhuzaifa.workers.dev/mcp

**Done when:** The remote MCP server (`learn-mcp-step-05`) keeps Better Auth sign-in in its own D1 database (`learn-mcp-step-05-auth`), connects to Neon Postgres via `pg` (`node-postgres`) with an error listener on every client, applies numbered SQL migrations (`0001`–`0004`) cleanly on a fresh Neon branch to normalize `staging.flat_sales` through 1NF, 2NF, and 3NF (`categories`, `customers`, `products`, `orders`, `order_items`) with `org_id` in every primary and foreign key, exposes `describe_schema`, `answer_business_question`, and `compare_designs` with fixed parameterized SQL scoped to the caller's company, passes real-database `workerd` tests, and works in both Claude and ChatGPT.

**By the end I want to understand:** How 1NF, 2NF, and 3NF eliminate update, insert, and delete anomalies, why `order_items.unit_price` is intentionally copied at sale time, and how putting `org_id` in every primary and foreign key blocks cross-company links inside Postgres itself.

---

## What I Built

Replaced the Workers KV notes store from Steps 02–04 with a multi-tenant **Neon Serverless Postgres** business database while keeping **Cloudflare D1** strictly for Better Auth OAuth 2.1 sign-in and company memberships:

1. **Dedicated Step 05 Resources (`AGENTS.md` — Copying a step):**
   - **Worker:** `learn-mcp-step-05` (`compatibility_date: "2026-12-05"`).
   - **Cloudflare D1 (`env.DB`):** `learn-mcp-step-05-auth` (`820d12f4-faa0-49b6-a7a8-5729725e9267`) — Better Auth OAuth 2.1, CIMD, `/login`, `/consent` (with *Switch Account*), and per-request live D1 role checks.
   - **Neon Postgres (`DATABASE_URL` secret):** Dedicated `step-05` production branch and `step-05-dev` development/test branch inside the `learn-mcp` Neon project.
2. **Workers-Safe `pg` Client & Numbered SQL Migration Runner (`src/db/client.ts`, `src/db/migrate.ts`, `scripts/migrate.ts`):**
   - Uses `node-postgres` (`pg`), the driver both Neon and Cloudflare recommend so Step 06 can place **Cloudflare Hyperdrive** directly in front of it without rewriting queries.
   - Opens a fresh short-lived `Client` per request (never shared across requests in Worker memory), attaches `client.on("error", ...)` **before** `connect()` so a dropped socket logs cleanly instead of crashing the Worker with an unhandled error event, enforces verified TLS (`ssl: { rejectUnauthorized: true }`), and closes the client in `finally`.
   - `npm run db:migrate` applies `db/migrations/0001_*.sql` … `0004_*.sql` in order inside `BEGIN … COMMIT` transactions and records SHA-256 checksums in `public.schema_migrations` so editing an applied migration in place is caught immediately.
3. **Three Read-Only MCP Tools (`src/server.ts`, `src/sales-queries.ts`):**
   - **`describe_schema` (`readOnlyHint: true`):** Returns table columns, composite `(org_id, …)` primary keys, foreign keys, `UNIQUE`/`CHECK` constraints, normal-form notes, and row counts owned by `caller.orgId` — with no sample rows so the payload stays small.
   - **`answer_business_question` (`readOnlyHint: true`):** Runs one of **10 named, fixed, parameterized SQL queries** (`monthly_revenue`, `top_products_by_revenue`, `top_customers_by_spend`, `revenue_by_category`, `revenue_by_city`, `recent_orders`, `unsold_products`, `customers_without_orders`, `price_change_impact`, `order_status_breakdown`) scoped to `$1 = caller.orgId`. Never accepts SQL written by the model.
   - **`compare_designs` (`readOnlyHint: true`):** Runs the same analytical question (`customer_cities`, `revenue_by_city`, `top_products`, or `catalog_and_customer_coverage`) against `staging.flat_sales` and the normalized 3NF `public` tables, showing the exact rows and anomalies side by side.
   - **`list_company_members` (`readOnlyHint: true`):** Admin-only company roster tool from Step 04, enforcing live D1 role checks (`403 Forbidden` for `member`).

---

## Spreadsheet Anomalies in `staging.flat_sales` (`0001_staging_flat_sales.sql`)

Before normalizing, Migration `0001` loads a year (`2026-01` to `2026-12`, 25 spreadsheet rows) of Stockroom distributor sales into `staging.flat_sales`. Three SQL checks show why an unnormalized spreadsheet causes wrong answers:

### 1. Update Anomaly (One Customer in Two Cities + One SKU Under Two Names)
Customer `CUST-01` (**Tariq Traders**, `tariq@tariqtraders.pk`) ordered from `Karachi` in Jan–May 2026 and relocated its main warehouse to `Lahore` in July 2026. Because `customer_city` was repeated on every order row, historical rows still say `Karachi`:

```sql
SELECT customer_code, customer_email,
       array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities,
       count(DISTINCT customer_city) AS city_count
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom'
GROUP BY customer_code, customer_email
HAVING count(DISTINCT customer_city) > 1;
-- Returns: CUST-01 | tariq@tariqtraders.pk | {Karachi,Lahore} | 2
```

Similarly, `SKU-OIL-5L` appears as `'Cooking Oil 5L'` (`2650.00`) in H1 and `'Premium Cooking Oil 5L'` (`2800.00`) in H2, splitting one product across two names in flat-table reports.

### 2. Insert Anomaly (Cannot Record Unsold Products or Zero-Order Customers)
Every row in `staging.flat_sales` is an order line with `NOT NULL` `order_code`, `order_date`, `quantities`, and `unit_prices`. Stockroom cannot add a newly stocked catalog item (**Kashmiri Saffron Tin 50g**, `SKU-SAFFRON-50G`) or a newly onboarded customer (**Quetta Bakers**, `CUST-07`) until an order exists.

### 3. Delete Anomaly (Deleting One Order Erases a Customer)
Customer `CUST-06` (**Peshawar Mart**, `procurement@peshawarmart.pk`, `Peshawar`) placed only one order (`ORD-2026-013`, row 20):

```sql
SELECT customer_code, min(customer_name) AS name, count(DISTINCT order_code) AS orders
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom'
GROUP BY customer_code
HAVING count(DISTINCT order_code) = 1;
-- Returns: CUST-06 | Peshawar Mart | 1
```

Deleting `ORD-2026-013` from `staging.flat_sales` permanently destroys Peshawar Mart's name, email, and city.

---

## Walkthrough: Normalizing from `0NF` → `1NF` → `2NF` → `3NF`

### Step 1 — First Normal Form (`0002_first_normal_form_1nf.sql`)
- **Rule (1NF):** Every column in every row holds a single atomic value (no repeating groups or delimited lists), and every row has a primary key.
- **Columns in `staging.flat_sales` that broke 1NF:** `product_skus`, `product_names`, `category_codes`, `category_names`, `category_tax_rates`, `quantities`, and `unit_prices` stuffed 2–3 semicolon-separated items into single cells on rows 3 (`ORD-2026-002`), 10 (`ORD-2026-006`), and 17 (`ORD-2026-011`).
- **Migration change:** Unpacked semicolon-delimited lists in lockstep with `CROSS JOIN LATERAL unnest(...) WITH ORDINALITY` into `staging.sales_1nf` (29 atomic rows, typed `integer` quantity and `numeric(12,2)` price), keyed by `PRIMARY KEY (org_id, order_code, product_sku)`.

### Step 2 — Second Normal Form (`0003_second_normal_form_2nf.sql`)
- **Rule (2NF):** Must be in 1NF, and every non-key column must depend on the **whole** composite primary key `(org_id, order_code, product_sku)` — never on only part of it (no partial dependencies).
- **Columns in `staging.sales_1nf` that broke 2NF:**
  - Depend only on `(org_id, order_code)`: `order_date`, `order_status`, `customer_code`, `customer_name`, `customer_email`, `customer_city`.
  - Depend only on `(org_id, product_sku)`: `product_name`, `category_code`, `category_name`, `category_tax_rate`, and current `catalog_price`.
  - Depend on the whole `(org_id, order_code, product_sku)` key: `quantity` and historical `unit_price`.
- **Migration change:** Split `staging.sales_1nf` into `staging.orders_2nf`, `staging.products_2nf` (resolving `SKU-OIL-5L` to its latest name `'Premium Cooking Oil 5L'` and catalog price `2800.00`), and `staging.order_items_2nf`.

### Step 3 — Third Normal Form (`0004_third_normal_form_3nf.sql`)
- **Rule (3NF):** Must be in 2NF, and no non-key column may transitively depend on another non-key column (every non-key fact depends on the key, the whole key, and nothing but the key).
- **Columns in 2NF that broke 3NF:**
  - In `staging.orders_2nf`: `order_code → customer_code → (customer_name, customer_email, customer_city)`. Keeping customer columns on orders left Tariq Traders with `Karachi` on H1 orders and `Lahore` on H2 orders.
  - In `staging.products_2nf`: `product_sku → category_code → (category_name, category_tax_rate)`. Category tax rate belongs to the category, not repeated on every product.
- **Migration change:** Created the five 3NF tables in `public` — `categories`, `customers`, `products`, `orders`, and `order_items` — with `org_id` leading **every** `PRIMARY KEY`, `UNIQUE`, and `FOREIGN KEY`, plus `NOT NULL` and `CHECK` constraints, and inserted zero-order `CUST-07` (*Quetta Bakers*) and unsold `SKU-SAFFRON-50G` (*Kashmiri Saffron Tin 50g*).

### Why `order_items.unit_price` Is Kept as a Copy on Purpose
Pure 3NF might tempt us to look up the price from `products.catalog_price` whenever we sum an order. That would be a business bug: when `SKU-OIL-5L` rose from PKR `2,650.00` to PKR `2,800.00` in July 2026 (and `SKU-RICE-25KG` rose from PKR `7,200.00` to PKR `7,500.00` in September 2026), earlier paid invoices must **never** change retroactively. Storing `unit_price` on `public.order_items` records the immutable contractual price at the moment of sale while `public.products.catalog_price` holds today's current list price (verified by `answer_business_question` → `price_change_impact`).

---

## Entity-Relationship Diagram (3NF Multi-Tenant Schema)

```mermaid
erDiagram
    categories ||--o{ products : "(org_id, category_id)"
    customers  ||--o{ orders : "(org_id, customer_id)"
    orders     ||--|{ order_items : "(org_id, order_id)"
    products   ||--o{ order_items : "(org_id, product_id)"

    categories {
        text org_id PK
        text category_id PK
        text name UK "UNIQUE (org_id, name)"
        numeric tax_rate_pct "CHECK (0..100)"
    }

    customers {
        text org_id PK
        text customer_id PK
        text name "NOT NULL"
        text email UK "UNIQUE (org_id, email)"
        text city "NOT NULL"
        timestamptz created_at
    }

    products {
        text org_id PK
        text product_id PK
        text sku UK "UNIQUE (org_id, sku)"
        text name "NOT NULL"
        text category_id FK "-> categories(org_id, category_id)"
        numeric catalog_price "CHECK (>= 0)"
        boolean active
    }

    orders {
        text org_id PK
        text order_id PK
        text customer_id FK "-> customers(org_id, customer_id)"
        date order_date "NOT NULL"
        text status "CHECK (pending|paid|shipped|cancelled)"
        timestamptz created_at
    }

    order_items {
        text org_id PK
        text order_id PK,FK "-> orders(org_id, order_id)"
        text product_id PK,FK "-> products(org_id, product_id)"
        integer quantity "CHECK (> 0)"
        numeric unit_price "Copy on purpose (sale-time price)"
    }
```

---

## How to Run, Migrate, Seed & Deploy

```bash
cd step-05-relational-databases
npm install

# 1. Apply D1 sign-in migrations (local + remote)
npm run auth:migrate:local
npm run auth:migrate:remote

# 2. Set BETTER_AUTH_SECRET and Neon dev DATABASE_URL in .dev.vars, then migrate Neon:
npm run db:migrate

# 3. Typecheck and run real-DB workerd tests:
npm run typecheck
npm test

# 4. Copy the sample dataset into your signed-in company's org_id (add --prod for production branch):
npm run db:seed -- --org <your_org_id>

# 5. Apply migrations to production `step-05` Neon branch, set Wrangler secrets, and deploy:
npm run db:migrate -- --prod
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL
npm run deploy
```

---

## Reflection

- **Learned:** I learned how 1NF splits multi-valued cells into atomic rows, 2NF removes partial dependencies on composite keys, and 3NF removes transitive dependencies so each fact lives in one table — while keeping `order_items.unit_price` on purpose so catalog price updates never rewrite historical sales, and putting `org_id` in every primary and foreign key so Postgres itself blocks cross-company links.
- **Hard:** Connecting `node-postgres` (`pg`) from the Cloudflare Workers `workerd` runtime to Neon needed careful handling of TLS options (stripping `channel_binding=require` while enforcing `ssl: { rejectUnauthorized: true }`) and attaching an `error` listener to every short-lived `Client`; testing against my real `step-05-dev` Neon branch instead of mocks caught every constraint and numeric-type detail immediately.
- **Next on my own:** Next I want to study Cloudflare Hyperdrive connection pooling and PostgreSQL `FORCE ROW LEVEL SECURITY` (`set_config('app.tenant_id', $1, true)`) in Book Chapter 19 (Lessons 19.8–19.12) before building Step 06.
