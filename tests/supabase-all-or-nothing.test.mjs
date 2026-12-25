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
