// saved-whole.ts: one card with everything behind it, in one transaction. A fake
// postgres.js client, so it also runs on CI's Node 20. The real thing, broken at
// every statement, is in tests/pg/scan-saved-whole-*.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseAdapter } from "../src/api/lib/supabase-compat.ts";
import { canTryAgain, isOpenTransaction, savedWhole, tolerant, whenSaved } from "../src/api/lib/saved-whole.ts";

const failure = (code) => Object.assign(new Error(`refused ${code}`), { code });
/** Logs what goes over the wire. "fail X" is refused with the next code of `codes`, while there are any. */
function client(...codes) {
  const log = [];
  const run = async (sql) => {
    log.push(sql);
    if (sql.startsWith("fail") && codes.length) throw failure(codes.shift());
    return [];
  };
  const open = (begin, end, undo) => async (fn) => {
    log.push(begin);
    try {
      const out = await fn({ unsafe: run, savepoint: open("SAVEPOINT", "RELEASE", "BACK") });
      log.push(end);
      return out;
    } catch (err) {
      log.push(undo);
      throw err;
    }
  };
  return { log, db: new SupabaseAdapter({ unsafe: run, begin: open("BEGIN", "COMMIT", "ROLLBACK") }) };
}
const say = (db, sql) => db.prepare(sql).run();

test("what must wait for the saved card runs after the commit, and only then", async () => {
  const { log, db } = client();
  const out = await savedWhole(db, async (tx) => {
    assert.equal(isOpenTransaction(tx), true);
    await whenSaved(tx, (saved) => say(saved, "after"));
    await say(tx, "card");
    return "saved";
  });
  assert.equal(out, "saved");
  assert.deepEqual(log, ["BEGIN", "card", "COMMIT", "after"]);
  await whenSaved(db, (saved) => say(saved, "at once"));
  assert.equal(log.at(-1), "at once");
});

test("a refusal that may pass leaves nothing and is thrown; a deadlock is tried again at once", async () => {
  const work = async (tx) => {
    await whenSaved(tx, (saved) => say(saved, "after"));
    await say(tx, "card");
    await say(tx, "fail stock");
  };
  const timeout = client("57014");
  await assert.rejects(savedWhole(timeout.db, work), /refused 57014/);
  assert.deepEqual(timeout.log, ["BEGIN", "card", "fail stock", "ROLLBACK"]);
  const deadlock = client("40P01");
  await savedWhole(deadlock.db, work);
  assert.deepEqual(deadlock.log, ["BEGIN", "card", "fail stock", "ROLLBACK", "BEGIN", "card", "fail stock", "COMMIT", "after"]);
});

test("data the database will never take fails its own step and does not keep the card open", async () => {
  const { log, db } = client("23502", "23502");
  await savedWhole(db, async (tx) => {
    await say(tx, "card");
    await tx.batch([tx.prepare("fail stock")]).catch((err) => assert.equal(canTryAgain(err), false));
  });
  assert.equal(log.at(-1), "COMMIT");
  assert.deepEqual(log.filter((l) => l === "ROLLBACK").length, 1);
});

test("a tolerant batch that fails undoes only itself", async () => {
  const { log, db } = client("23502");
  await savedWhole(db, async (tx) => {
    await say(tx, "card");
    await assert.rejects(tolerant(tx).batch([tx.prepare("fail material")]));
    await say(tx, "last");
  });
  assert.deepEqual(log, ["BEGIN", "card", "SAVEPOINT", "fail material", "BACK", "last", "COMMIT"]);
});

test("a database without transactions, or one already in one, just runs the work", async () => {
  const plain = { prepare: () => ({}) };
  assert.equal(await savedWhole(plain, async (tx) => tx === plain), true);
  const { log, db } = client();
  await db.transaction((outer) => savedWhole(outer, (tx) => say(tx, "card")));
  assert.equal(log.filter((l) => l === "BEGIN").length, 1);
});

test("what can be tried again", () => {
  for (const code of ["57014", "40P01", "55P03", "53300"]) assert.equal(canTryAgain(failure(code)), true, code);
  for (const code of ["23502", "22P02", "42703"]) assert.equal(canTryAgain(failure(code)), false, code);
  assert.equal(canTryAgain(new Error("lot refused")), false);
});
