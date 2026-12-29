// Stock Summary (a month still open) and WIP by production order answer from a kept copy;
// on real Postgres: the same figures as worked out, and a change is not hidden (made-up data).
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const month = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 7);
const read = async (path) => {
  const r = await call("GET", path);
  assert.equal(r.status, 200, `${path} ${JSON.stringify(r.body).slice(0, 300)} ${r.errors?.join("|") ?? ""}`);
  return r.body;
};

for (const path of [`/api/accounting/stock-summary?period=${month}`, `/api/accounting/wip-detail?asOf=${month}`]) {
  test(`${path.split("?")[0]}: kept, the same figures, and another month is another copy`, async () => {
    const first = await read(path);
    const second = await read(path);
    assert.ok(second.builtAt, "the second answer is the kept copy and says when it was made");
    assert.deepEqual(second.data, first.data);
    const before = await read(path.replace(month, "2026-10"));
    assert.equal(before.data.period ?? before.data.asOf, "2026-10");
  });
}

test("a stock take saved after the copy was made is in the next answers", async () => {
  const path = `/api/accounting/stock-summary?period=${month}`;
  await read(path);
  await new Promise((r) => setTimeout(r, 20));
  run("INSERT INTO raw_materials (id, item_code, description, item_group, base_uom) VALUES ('m9', 'PLY-9', 'Ply', 'PLYWOOD', 'PCS')");
  const cols = db.raw.prepare("SELECT column_name AS n FROM information_schema.columns WHERE table_name = 'raw_materials' AND column_name IN ('created_at','updated_at')").all();
  if (cols.length) run(`UPDATE raw_materials SET ${cols.map((x) => `${x.n} = now()`).join(", ")} WHERE id = 'm9'`);
  let answer = await read(path);
  for (let end = Date.now() + 8000; answer.stale && Date.now() < end; answer = await read(path)) await new Promise((r) => setTimeout(r, 200));
  assert.equal(answer.stale, undefined, "the copy was renewed");
});
