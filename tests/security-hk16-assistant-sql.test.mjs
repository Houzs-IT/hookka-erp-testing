// ---------------------------------------------------------------------------
// security-hk16-assistant-sql.test.mjs — HK-16 (security audit 2026-12-15).
//
// The assistant's run_select_query keyword blacklist missed pg_terminate_backend,
// set_config, lo_*, dblink and nextval, and the query could read the session,
// password and 2FA tables. It now also refuses those functions, SELECT INTO,
// row locks and the credential tables / columns, and it runs inside a READ ONLY
// transaction with a 5-second statement_timeout.
//
// Behavioural: checkSqlSafety directly, and the real tool's execute() over a
// recording DB stub. No database, no network.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const mod = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/assistant-tools.ts")).href);
const { checkSqlSafety } = mod;

const REFUSED = [
  "SELECT pg_terminate_backend(123)",
  "SELECT set_config('role', 'postgres', false)",
  "SELECT lo_get(1234)",
  "SELECT * FROM dblink('host=x', 'select 1') AS t(a int)",
  "SELECT nextval('invoice_seq')",
  "SELECT query_to_xml('delete from customers', true, true, '')",
  "SELECT * INTO zz_copy FROM customers",
  "SELECT * FROM customers FOR UPDATE",
  "SELECT pg_advisory_lock(1)",
  "SELECT token FROM user_sessions",
  'SELECT * FROM "users"',
  "SELECT email FROM public.users",
  "SELECT u.email FROM sales_orders s JOIN users u ON u.id = s.createdBy",
  "SELECT * FROM worker_pins",
  "SELECT * FROM mcp_tokens",
  "SELECT * FROM password_reset_tokens",
  "SELECT passwordHash FROM staff_view",
  "SELECT qrtoken FROM delivery_orders",
  "SELECT usename, passwd FROM pg_shadow",
];

const ALLOWED = [
  "SELECT id, name FROM customers WHERE name ILIKE '%zz%'",
  "WITH t AS (SELECT customerId, SUM(totalSen) s FROM sales_orders GROUP BY 1) SELECT * FROM t",
  "SELECT COUNT(*) FROM delivery_orders WHERE status = 'DELIVERED'",
  "SELECT id FROM purchase_orders ORDER BY createdAt DESC LIMIT 5",
  "SELECT created_by_user, total FROM invoices",
];

test("HK-16: dangerous functions, SELECT INTO, row locks and credential tables are refused", () => {
  for (const sql of REFUSED) {
    const r = checkSqlSafety(sql);
    assert.equal(r.ok, false, `must refuse: ${sql}`);
  }
});

test("HK-16: ordinary reporting queries still pass", () => {
  for (const sql of ALLOWED) {
    assert.deepEqual(checkSqlSafety(sql), { ok: true }, `must allow: ${sql}`);
  }
});

test("HK-16: the query runs in a READ ONLY transaction with a statement timeout", async () => {
  const def = mod.TOOLS.find((t) => t.schema.name === "run_select_query");
  assert.ok(def, "run_select_query tool found");
  const batches = [];
  const prepare = (sql) => ({
    sql,
    bind() {
      return this;
    },
    async run() {
      return { success: true };
    },
    async all() {
      throw new Error("must not run outside the read-only batch");
    },
  });
  const c = {
    var: {
      DB: {
        prepare,
        async batch(st) {
          batches.push(st.map((s) => s.sql));
          return [{ results: [] }, { results: [] }, { results: [{ n: 1 }] }];
        },
      },
    },
    get: () => undefined,
    req: { header: () => undefined },
  };
  const out = await def.execute(c, { sql: "SELECT COUNT(*) AS n FROM customers" });
  assert.deepEqual(out, { rowCount: 1, results: [{ n: 1 }] });
  assert.equal(batches.length, 1);
  assert.equal(batches[0][0], "SET TRANSACTION READ ONLY");
  assert.match(batches[0][1], /^SET LOCAL statement_timeout = \d+$/);
  assert.match(batches[0][2], /FROM customers/);
});
