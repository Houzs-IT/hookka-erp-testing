// "Department completed today" on the Scan page: its small questions (names, holidays,
// the punch, the departments, the hours so far) go to the database together.
import test from "node:test";
import assert from "node:assert/strict";
import { breakable, openFactory, WAYS } from "./_scan-whole.mjs";
import { packApp } from "../_worker-pack-db.mjs";
import { T1 } from "../_work-order-db.mjs";

test("the count of a worker on shift takes a few trips, and says the same as one by one", async () => {
  const db = openFactory();
  await (await WAYS["a schedule barcode"](db)).go();
  const line = breakable(db);
  const ask = async () => {
    line.reset();
    const { status, body } = await packApp(db)("GET", "/api/worker/dept-completed", undefined, T1);
    assert.equal(status, 200, JSON.stringify(body));
    return { data: body.data, asked: line.log.slice() };
  };
  await ask(); // what a new server sets up
  const together = await ask();
  assert.equal(together.data.now, "WOOD_CUT");
  assert.equal(together.data.depts[0].code, "WOOD_CUT");
  db.joinsReads = false;
  const apart = await ask();
  assert.deepEqual(together.data, apart.data);
  console.log("trips", together.asked.length, "instead of", apart.asked.length);
  const small = (log) => log.filter((q) => !/dept_done|^\s*(BEGIN|COMMIT)/i.test(q)).length;
  assert.ok(small(together.asked) <= 4, together.asked.map((q) => q.replace(/\s+/g, " ").slice(0, 120)).join("\n"));
});
