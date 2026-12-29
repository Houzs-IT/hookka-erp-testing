// The delivery order routes over one in-memory SQLite database, for tests that
// walk a DO through its whole life. Batches are real transactions (a failure
// undoes all of it), and the two Postgres things the routes lean on are kept:
// a division by zero is an error, and the advisory lock exists (and does nothing).
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { needsSqlite, sqliteD1 } from "./_sqlite-d1.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: deliveryOrders } = await import("../src/api/routes/delivery-orders.ts");

export { needsSqlite };

// The delivered email holds back 10 s for a signed copy; the tests do not.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => realTimeout(fn, ms === 10_000 ? 0 : ms, ...args);

const init = readFileSync("migrations/0001_init.sql", "utf8");
// Columns only, no constraints: a fixture names just what matters.
const table = (name, extra = "") => {
  const body = new RegExp(`CREATE TABLE ${name} \\(([\\s\\S]*?)\\n\\);`).exec(init)[1];
  const cols = new Map(body.split("\n").map((l) => /^\s+(\w+)\s+(TEXT|INTEGER|REAL)/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
  for (const def of ["orgId TEXT DEFAULT 'hookka'", ...extra.split(", ").filter(Boolean)]) cols.set(def.split(" ")[0], def.slice(def.indexOf(" ") + 1));
  return `CREATE TABLE ${name} (${[...cols].map(([n, type]) => `${n} ${type}`).join(", ")});`;
};

const DDL = [
  table("customers"), table("delivery_hubs"), table("products", "pieces TEXT"),
  table("sales_orders", "isStock INTEGER DEFAULT 0"), table("sales_order_items"),
  table("production_orders", "consignmentOrderId TEXT, serviceOrderId TEXT, repairscope TEXT, source_line_no INTEGER, stock_line_no INTEGER"), table("job_cards"),
  table("delivery_orders", "driverContactPerson TEXT, vehicleId TEXT, vehicleType TEXT, driverPhone TEXT, delivery_incomplete INTEGER DEFAULT 0, dispatchEmailAt TEXT, deliveredEmailAt TEXT"),
  table("delivery_order_items", "invoiced_qty INTEGER DEFAULT 0"),
  table("invoices", "customerAddress TEXT, attention TEXT, taxSen INTEGER, customerPhone TEXT, createdAt TEXT, isOpening INTEGER, reference TEXT, customerSO TEXT, customerPOId TEXT"),
  table("invoice_items", "production_order_id TEXT, delivery_order_item_id TEXT, so_item_id TEXT"),
  table("fg_units", "cnId TEXT"), table("fg_batches"), table("cost_ledger"),
  table("rack_locations"), table("rack_items"), table("stock_movements"), table("so_status_changes"),
  table("credit_notes"), table("debit_notes"), table("e_invoices"), table("invoice_payments"),
  "CREATE TABLE credit_note_allocations (id TEXT, credit_note_id TEXT, invoice_id TEXT, amount_sen INTEGER);",
  `CREATE TABLE ledger_journal_entries (id TEXT, postedAt TEXT DEFAULT CURRENT_TIMESTAMP, sourceType TEXT, sourceId TEXT, legNo INTEGER, accountCode TEXT, debitSen INTEGER, creditSen INTEGER,
     description TEXT, prevHash TEXT, rowHash TEXT, actorUserId TEXT, orgId TEXT, reversedById TEXT, hidden INTEGER DEFAULT 0);`,
  "CREATE TABLE delivery_returns (id TEXT, return_no TEXT, delivery_order_id TEXT, status TEXT);",
  "CREATE TABLE delivery_return_items (id TEXT, delivery_return_id TEXT, production_order_id TEXT, product_code TEXT, quantity REAL);",
  "CREATE TABLE service_orders (id TEXT, hubId TEXT, sourceType TEXT, sourceId TEXT, customerId TEXT, customerName TEXT);",
  "CREATE TABLE outbox_emails (id TEXT, to_address TEXT, subject TEXT, body_html TEXT, body_text TEXT, payload_json TEXT, attachments_json TEXT, org_id TEXT, status TEXT);",
  "CREATE TABLE drivers (id TEXT, name TEXT, phone TEXT);",
  "CREATE TABLE kv_config (key TEXT, value TEXT);",
  "CREATE TABLE users (id TEXT, displayName TEXT);",
  `CREATE TABLE fg_stock_events (id TEXT, org_id TEXT DEFAULT 'hookka', fg_unit_id TEXT, event_type TEXT, direction INTEGER, from_status TEXT, to_status TEXT,
     doc_type TEXT, doc_id TEXT, doc_no TEXT, product_code TEXT, batch_id TEXT, unit_cost_sen INTEGER, note TEXT, actor_type TEXT, actor_id TEXT, actor_name TEXT,
     reverses_doc_type TEXT, reverses_doc_id TEXT, occurred_at TEXT, created_at TEXT);`,
  "CREATE TABLE audit_events (id TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);",
].join("\n");

export function doApp(rows) {
  const { DB: base, sqlite, all, insert, postgres } = sqliteD1(DDL, rows);
  // The race locks: nothing to lock on one connection.
  sqlite.function("hashtext", (_key) => 0);
  sqlite.function("pg_advisory_xact_lock", (_lock) => 0);
  const pg = (sql) =>
    sql
      .replace(/::(bigint|int|integer|text)\b/g, "")
      // SQLite cannot name the columns of a VALUES list in its alias.
      .replace(/\((VALUES [\s\S]*?\))\)\s*AS (\w+)\(([\w, ]+)\)/g, (_, values, alias, cols) =>
        `(SELECT ${cols.split(",").map((col, i) => `column${i + 1} AS ${col.trim()}`).join(", ")} FROM (${values})) AS ${alias}`);
  // One connection: everything queues, so a plain statement never lands inside
  // another request's open transaction.
  let turn = Promise.resolve();
  const queued = (work) => {
    const mine = turn.then(work);
    turn = mine.catch(() => {});
    return mine;
  };
  const wrap = (stmt, sql) => {
    const read = async () => {
      try {
        const { results } = await stmt.all();
        if (/^\s*SELECT 1 \/ CASE/.test(sql) && Object.values(results[0])[0] === null) throw new Error("division by zero");
        return results.map((r) => ({ ...r }));
      } catch (e) {
        throw new Error(`${e.message} :: ${sql.replace(/\s+/g, " ").slice(0, 200)}`);
      }
    };
    return {
      sql,
      now: () => (/^\s*(SELECT|WITH)/i.test(sql) ? read().then((results) => ({ success: true, results })) : stmt.run()),
      bind: (...args) => wrap(stmt.bind(...args), sql),
      all: async () => ({ results: await queued(read) }),
      first: async () => (await queued(read))[0] ?? null,
      run: () => queued(() => stmt.run()),
    };
  };
  const hooks = { beforeBatch: null };
  const DB = postgres ? {
    joinsReads: postgres.joinsReads,
    prepare: base.prepare,
    batch: async (list) => {
      const texts = list.map((s) => s.text);
      if (hooks.beforeBatch && texts.some((s) => !/^\s*(SELECT|WITH)/i.test(s))) await hooks.beforeBatch(texts);
      return base.batch(list);
    },
  } : {
    prepare: (sql) => {
      const lite = pg(sql);
      if (/^\s*(CREATE|ALTER|DO)\b|cust-factory-stock/i.test(lite)) return wrap(base.prepare("SELECT 1 WHERE 0"), lite);
      return wrap(base.prepare(lite), lite);
    },
    batch: async (list) => {
      const writes = list.some((s) => !/^\s*(SELECT|WITH)/i.test(s.sql));
      if (writes && hooks.beforeBatch) await hooks.beforeBatch(list.map((s) => s.sql));
      return queued(async () => {
        sqlite.exec("BEGIN");
        try {
          const out = [];
          for (const s of list) out.push(await s.now());
          sqlite.exec("COMMIT");
          return out;
        } catch (e) {
          sqlite.exec("ROLLBACK");
          throw e;
        }
      });
    },
  };
  const app = new Hono();
  app.onError((e, c) => c.json({ success: false, error: `CRASH ${e?.stack ?? e}` }, 500));
  app.use("*", async (c, next) => {
    c.set("DB", DB); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/do", deliveryOrders);
  // What a request leaves running (its emails) is waited for before the answer.
  const call = async (method, path, body) => {
    const later = [];
    const res = await app.request(`/do/${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, {}, { waitUntil(p) { later.push(p); }, passThroughOnException() {} });
    const out = { status: res.status, body: await res.json() };
    await Promise.allSettled(later);
    return out;
  };
  return { DB, call, all, insert, hooks, postgres, one: (sql, ...a) => all(sql, ...a)[0], exec: (sql) => sqlite.exec(sql) };
}
