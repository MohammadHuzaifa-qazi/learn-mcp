import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers, type CallerContext } from "./auth";
import { withPgClient } from "./db/client";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  compareDatabaseDesigns,
  describeSalesSchema,
  DESIGN_COMPARISONS,
} from "./sales-queries";

const companyMemberSchema = z.object({
  userId: z.string().describe("Unique user ID of the company member."),
  name: z.string().describe("Display name of the company member."),
  email: z.string().describe("Work email address of the company member."),
  role: z
    .enum(["admin", "member"])
    .describe("Current company role looked up in D1 ('admin' or 'member')."),
  joinedAt: z
    .string()
    .describe("ISO 8601 UTC timestamp when the member joined the company."),
});

const schemaColumnOutputSchema = z.object({
  name: z.string().describe("Column name."),
  dataType: z.string().describe("PostgreSQL data type."),
  nullable: z.boolean().describe("Whether NULL values are permitted."),
  defaultValue: z
    .string()
    .nullable()
    .describe("SQL default expression, or null when none is defined."),
});

const schemaForeignKeyOutputSchema = z.object({
  constraintName: z.string().describe("PostgreSQL foreign-key constraint name."),
  columns: z
    .array(z.string())
    .describe("Local referencing columns (always beginning with org_id)."),
  referencedTable: z
    .string()
    .describe("Target schema-qualified table name."),
  referencedColumns: z
    .array(z.string())
    .describe("Target primary-key columns (always beginning with org_id)."),
  onDelete: z
    .string()
    .describe("ON DELETE action enforced by PostgreSQL (RESTRICT or CASCADE)."),
});

const schemaTableOutputSchema = z.object({
  schema: z.string().describe("PostgreSQL schema ('public' or 'staging')."),
  table: z.string().describe("Table name."),
  normalFormStage: z
    .string()
    .describe("Normal-form stage ('3NF', '2NF', '1NF', or 'Unnormalized (0NF)')."),
  purpose: z.string().describe("Role of this table in the Stockroom sales design."),
  companyRowCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Number of rows owned by the signed-in user's company (org_id)."),
  primaryKey: z
    .array(z.string())
    .describe("Ordered primary-key columns."),
  uniqueConstraints: z
    .array(z.array(z.string()))
    .describe("Additional unique key column groups."),
  foreignKeys: z
    .array(schemaForeignKeyOutputSchema)
    .describe("Foreign keys linking this table to parent tables."),
  checkConstraints: z
    .array(z.string())
    .describe("CHECK constraint definitions enforced by PostgreSQL."),
  columns: z
    .array(schemaColumnOutputSchema)
    .describe("Ordered table columns and types."),
});

function databaseUnavailableError(action: string, err: unknown) {
  const detail =
    err instanceof Error && err.message.startsWith("DATABASE_URL")
      ? ` (${err.message})`
      : "";
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Could not ${action} because the Neon Postgres database could not be reached${detail}. ` +
          `Verify DATABASE_URL is set and migrations have been applied with npm run db:migrate.`,
      },
    ],
  };
}

function formatSchemaSummaryText(
  orgName: string,
  result: Awaited<ReturnType<typeof describeSalesSchema>>,
): string {
  const lines = result.tables.map((t) => {
    const pk = t.primaryKey.length > 0 ? `PK(${t.primaryKey.join(", ")})` : "no PK";
    const fks =
      t.foreignKeys.length > 0
        ? `; FKs: ${t.foreignKeys
            .map(
              (fk) =>
                `(${fk.columns.join(", ")}) -> ${fk.referencedTable}(${fk.referencedColumns.join(", ")})`,
            )
            .join(", ")}`
        : "";
    const cols = t.columns
      .map((c) => `${c.name}:${c.dataType}${c.nullable ? "?" : ""}`)
      .join(", ");
    return (
      `- ${t.schema}.${t.table} [${t.normalFormStage}, ${t.companyRowCount} company rows] — ${pk}${fks}\n` +
      `  Purpose: ${t.purpose}\n` +
      `  Columns: ${cols}`
    );
  });

  return (
    `Stockroom sales schema for "${orgName}" (${result.tables.length} tables):\n` +
    `${result.designSummary}\n\n` +
    lines.join("\n")
  );
}

/**
 * Builds a fresh per-request MCP server bound to the verified `caller`.
 *
 * Security & tenant isolation guarantees:
 * - `caller.orgId` and `caller.userId` come exclusively from the verified OAuth
 *   JWT, and `caller.role` is re-checked in D1 (`env.DB`) on every request.
 * - Business sales queries run against Neon Postgres (`env.DATABASE_URL`) using
 *   fixed, reviewed, parameterized SQL (`$1 = caller.orgId`).
 * - No tool ever accepts raw SQL, a company ID, or a user ID from the model.
 */
export function createServer(env: Env, caller: CallerContext): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-05",
      version: "1.0.0",
    },
    {
      instructions:
        `Signed-in Stockroom sales analytics server for company "${caller.orgName}". ` +
        `describe_schema inspects tables, keys, and normal-form structure; ` +
        `answer_business_question runs fixed business metrics for your company; ` +
        `compare_designs contrasts the unnormalized staging.flat_sales spreadsheet with the 3NF schema.`,
    },
  );

  // ---- 1. describe_schema -------------------------------------------------
  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales database schema",
      description:
        "Inspect the Stockroom Neon Postgres database design: tables, columns, primary keys, " +
        "composite `(org_id, ...)` foreign keys, unique/check constraints, normal-form notes, " +
        "and row counts owned by the signed-in user's company. Does not return sample data rows " +
        "or compute revenue totals — use answer_business_question for sales metrics or " +
        "compare_designs to inspect spreadsheet anomalies.",
      inputSchema: z.object({
        includeStaging: z
          .boolean()
          .default(false)
          .describe(
            "Set true to also include `staging.flat_sales`, `staging.sales_1nf`, and the 2NF staging tables alongside the 3NF `public` tables. Defaults to false to keep output concise.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        designSummary: z
          .string()
          .describe("High-level summary of the 3NF multi-tenant design."),
        tables: z
          .array(schemaTableOutputSchema)
          .describe("Metadata for each inspected table, with no sample rows."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ includeStaging }) => {
      try {
        const result = await withPgClient(env.DATABASE_URL, (client) =>
          describeSalesSchema(client, caller.orgId, includeStaging),
        );
        return {
          content: [
            {
              type: "text",
              text: formatSchemaSummaryText(caller.orgName, result),
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        return databaseUnavailableError("describe the sales database schema", err);
      }
    },
  );

  // ---- 2. answer_business_question ----------------------------------------
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a Stockroom sales business question",
      description:
        "Answer one of ten named Stockroom sales questions (`monthly_revenue`, `top_products_by_revenue`, " +
        "`top_customers_by_spend`, `revenue_by_category`, `revenue_by_city`, `recent_orders`, " +
        "`unsold_products`, `customers_without_orders`, `price_change_impact`, `order_status_breakdown`) " +
        "using a fixed, parameterized SQL query over the 3NF tables scoped to the signed-in user's company. " +
        "Does not accept raw SQL and does not query unnormalized staging tables — use compare_designs " +
        "to contrast the old flat spreadsheet with the 3NF tables, or describe_schema to inspect table structure.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Named business question to run: monthly_revenue, top_products_by_revenue, top_customers_by_spend, revenue_by_category, revenue_by_city, recent_orders, unsold_products, customers_without_orders, price_change_impact, or order_status_breakdown.",
          ),
        year: z
          .number()
          .int()
          .min(2020)
          .max(2035)
          .optional()
          .describe(
            "Optional four-digit calendar year filter (for example 2026) on order_date. Omit to include all years.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(12)
          .describe(
            "Maximum number of result rows to return (1 to 25). Defaults to 12 so a full year of monthly_revenue fits in one call.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        question: z.enum(BUSINESS_QUESTIONS).describe("Executed question identifier."),
        questionTitle: z.string().describe("Human-readable title of the metric."),
        appliedFilters: z.object({
          year: z.number().int().nullable().describe("Applied year filter, or null."),
          limit: z.number().int().describe("Maximum rows requested."),
        }),
        rowCount: z.number().int().nonnegative().describe("Number of rows returned."),
        rows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Typed result rows for the requested business question."),
        summaryText: z.string().describe("Concise human-readable summary of the answer."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, year, limit }) => {
      try {
        const result = await withPgClient(env.DATABASE_URL, (client) =>
          answerBusinessQuestion(client, caller.orgId, question, {
            ...(year !== undefined ? { year } : {}),
            limit,
          }),
        );
        return {
          content: [{ type: "text", text: result.summaryText }],
          structuredContent: result,
        };
      } catch (err) {
        return databaseUnavailableError(
          `answer business question "${question}"`,
          err,
        );
      }
    },
  );

  // ---- 3. compare_designs -------------------------------------------------
  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat spreadsheet vs 3NF schema",
      description:
        "Run the same check against the unnormalized `staging.flat_sales` spreadsheet and the " +
        "normalized 3NF `public` tables for the signed-in user's company (`customer_cities`, " +
        "`revenue_by_city`, `top_products`, or `catalog_and_customer_coverage`), returning both " +
        "result sets and explaining the exact 1NF, 2NF, and 3NF update, insert, and delete anomalies. " +
        "Does not accept arbitrary SQL and does not modify data.",
      inputSchema: z.object({
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .describe(
            "Comparison to run: `customer_cities` (shows customers with multiple cities in flat_sales), `revenue_by_city` (shows city revenue drift and multi-product cell failures), `top_products` (shows packed cells and product name drift), or `catalog_and_customer_coverage` (shows insert and delete anomalies).",
          ),
      }),
      outputSchema: z.object({
        organizationId: z
          .string()
          .describe("Company ID (`org_id`) bound to the caller's verified token."),
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .describe("Executed comparison identifier."),
        title: z.string().describe("Headline describing what was compared."),
        flatDesignRows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Result rows computed from `staging.flat_sales`."),
        normalizedDesignRows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Result rows computed from the normalized 3NF `public` tables."),
        anomaliesDetected: z
          .array(z.string())
          .describe("Concrete normalization anomalies proven by the two result sets."),
        explanation: z
          .string()
          .describe("Plain-English explanation of why the two designs differ."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      try {
        const result = await withPgClient(env.DATABASE_URL, (client) =>
          compareDatabaseDesigns(client, caller.orgId, comparison),
        );

        const textLines = [
          `${result.title}`,
          `${result.explanation}`,
          "",
          "Anomalies detected:",
          ...(result.anomaliesDetected.length > 0
            ? result.anomaliesDetected.map((a) => `- ${a}`)
            : ["- None (no company data seeded yet)."]),
          "",
          `Flat spreadsheet rows (${result.flatDesignRows.length}): ${JSON.stringify(result.flatDesignRows)}`,
          `Normalized 3NF rows (${result.normalizedDesignRows.length}): ${JSON.stringify(result.normalizedDesignRows)}`,
        ];

        return {
          content: [{ type: "text", text: textLines.join("\n") }],
          structuredContent: result,
        };
      } catch (err) {
        return databaseUnavailableError(
          `run design comparison "${comparison}"`,
          err,
        );
      }
    },
  );

  // ---- 4. list_company_members (admin-only, carried over from Step 04) ----
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List all members and roles in the signed-in user's Stockroom company from D1. " +
        "Restricted to company admins; returns a 403 Forbidden error when called by a " +
        "non-admin member. Does not query sales records — use answer_business_question for sales data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        organizationId: z.string().describe("ID of the signed-in user's company."),
        organizationName: z
          .string()
          .describe("Display name of the signed-in user's company."),
        callerRole: z
          .enum(["admin", "member"])
          .describe("Verified live role of the caller in D1."),
        members: z
          .array(companyMemberSchema)
          .describe("Members belonging to the caller's company."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (caller.role !== "admin") {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text:
                `403 Forbidden: list_company_members requires the "admin" role in "${caller.orgName}", ` +
                `but your current role is "${caller.role}". Ask a company admin if you need the member roster.`,
            },
          ],
        };
      }

      try {
        const members = await listCompanyMembers(env.DB, caller.orgId);
        const output = {
          organizationId: caller.orgId,
          organizationName: caller.orgName,
          callerRole: caller.role,
          members,
        };
        const lines = members.map(
          (m) => `- ${m.name} <${m.email}> — role: ${m.role} (userId: ${m.userId})`,
        );

        return {
          content: [
            {
              type: "text",
              text:
                `Company "${caller.orgName}" (${members.length} ${members.length === 1 ? "member" : "members"}):\n` +
                lines.join("\n"),
            },
          ],
          structuredContent: output,
        };
      } catch {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: "Could not list company members because the auth database is temporarily unavailable.",
            },
          ],
        };
      }
    },
  );

  return server;
}
