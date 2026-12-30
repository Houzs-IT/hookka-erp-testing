// ---------------------------------------------------------------------------
// supabase-all-or-nothing.test.mjs — SupabaseAdapter.allOrNothing: a card write
// and its stock commit together or not at all. A fake postgres.js client, so it
// also runs on CI's Node 20.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { SupabaseAdapter } = await import("../src/api/lib/supabase-compat.ts");
const { Hono } = await import("hono");
const routes = (await import("../src/api/routes/production-orders.ts")).default;

/** Logs what goes over the wire. A statement holding "bad" fails. */
const client = (more = () => ({})) => {
  const log = [];
  const run = async (sql) => {
    log.push(sql);
    if (sql.includes("bad")) throw new Error("bad statement");
    return [];
  };
  const begin = async (fn) => {
    log.push("BEGIN");
    try {
      const tx = { unsafe: run };
      const result = await fn(Object.assign(tx, more(tx)));
      log.push("COMMIT");
      return result;
    } catch (err) {
      log.push("ROLLBACK");
      throw err;
    }
  };
  return { log, db: new SupabaseAdapter({ unsafe: run, begin }) };
};

test("every statement, batches included, runs in the one transaction", async () => {
  const { log, db } = client();
  const answer = await db.allOrNothing(async (tx) => {
    await tx.prepare("SELECT 1").all();
    await tx.batch([tx.prepare("SELECT 2"), tx.prepare("SELECT 3")]);
    return "saved";
  });
  assert.equal(answer, "saved");
  assert.deepEqual(log, ["BEGIN", "SELECT 1", "SELECT 2", "SELECT 3", "COMMIT"]);
});

test("a failed statement undoes everything, also when the caller caught it", async () => {
  for (const run of [(tx) => tx.prepare("bad").all(), (tx) => tx.batch([tx.prepare("bad")])]) {
    const { log, db } = client();
    await assert.rejects(
      db.allOrNothing(async (tx) => {
        await tx.prepare("SELECT 1").all();
        await run(tx).catch(() => {});
        // What the caller sends after that never leaves: Postgres could only refuse it.
        await tx.prepare("SELECT 2").all().catch(() => {});
        await tx.batch([tx.prepare("SELECT 3")]).catch(() => {});
      }),
      /bad statement/,
    );
    assert.deepEqual(log, ["BEGIN", "SELECT 1", "bad", "ROLLBACK"]);
  }
});

test("inside another transaction it refuses, where it could not undo everything", async () => {
  const { log, db } = client((s) => ({ savepoint: (fn) => fn(s) }));
  await assert.rejects(db.transaction((outer) => outer.allOrNothing((tx) => tx.prepare("SELECT 1").all())));
  assert.deepEqual(log, ["BEGIN", "ROLLBACK"]);
});

test("a bulk completion locks its cards, then writes them and their WIP stock in one transaction", async () => {
  const DONE = { status: "COMPLETED", completedDate: "2026-12-01" };
  const orders = ["po0", "po1"].map((id) => ({ id, poNo: id, lineNo: 1, quantity: 1, status: "PENDING", orgId: "hookka" }));
  const cards = orders.map(({ id }, i) => ({
    id: `jc${i}`, productionOrderId: id, departmentCode: "FAB_CUT", sequence: 1, status: "WAITING", wipKey: "K", wipCode: `W${i}`, wipQty: 1, branchKey: "",
  }));
  const ANSWERS = [
    [/^\s*UPDATE job_cards SET\s+status/, () => cards.map((card) => ({ ...Object.assign(card, DONE), writtenAt: new Date() }))],
    [/INSERT INTO wip_cascade_log/, () => cards.map(({ id }) => ({ jcId: id, laterMoves: 0 }))],
    [/^\s*SELECT[^]*FROM job_cards/, () => cards],
    [/^\s*SELECT[^]*FROM production_orders/, () => orders],
  ];
  const log = [];
  const answer = (sql) => ANSWERS.find(([statement]) => statement.test(sql))?.[1]() ?? [];
  const on = (connection) => async (sql) => {
    log.push(`${connection} ${sql.trim()}`);
    // Reads joined into one statement (db-reads.ts askJoined): each has its own answer.
    const joined = [...sql.matchAll(/json_agg\(q(\d+)\) FROM \(\n([^]*?)\n\) q\1\)/g)];
    return structuredClone(joined.length ? [Object.fromEntries(joined.map(([, i, question]) => [`a${i}`, answer(question)]))] : answer(sql));
  };
  const begin = async (fn) => {
    log.push("BEGIN");
    const result = await fn({ unsafe: on("tx") });
    log.push("COMMIT");
    return result;
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", new SupabaseAdapter({ unsafe: on("outside"), begin }));
    for (const [key, value] of Object.entries({ orgId: "hookka", userId: "u1", userRole: "SUPER_ADMIN" })) c.set(key, value);
    await next();
  });
  app.route("/", routes);
  const patches = cards.map(({ id, productionOrderId }) => ({ poId: productionOrderId, jobCardId: id, ...DONE }));
  const kv = { get: async () => null, getWithMetadata: async () => ({ value: null, metadata: null }), put: async () => {}, delete: async () => {} };
  const res = await app.request("/bulk-patch", { method: "POST", body: JSON.stringify({ patches }) }, { SESSION_CACHE: kv }, { waitUntil() {}, passThroughOnException() {} });
  assert.deepEqual((await res.json()).results.map((r) => r.success), [true, true]);

  const at = (statement, from = 0) => log.findIndex((line, i) => i >= from && statement.test(line));
  const lock = at(/FROM job_cards [^]*ORDER BY id FOR UPDATE$/);
  const commit = at(/^COMMIT$/, lock);
  assert.equal(log[lock - 1], "BEGIN");
  const steps = [/UPDATE job_cards SET\s+status/, /INSERT INTO wip_cascade_log/, /INSERT INTO wip_items/].map((statement) => at(statement));
  assert.deepEqual([lock, ...steps, commit], [lock, ...steps, commit].sort((a, b) => a - b));
  assert.ok(lock > 0 && !steps.includes(-1), log.join("\n"));
  assert.deepEqual(log.slice(lock, commit).filter((line) => !line.startsWith("tx ")), [], "a query beside the transaction waits for it forever");
});
