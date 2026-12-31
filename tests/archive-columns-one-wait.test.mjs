// The archive tables get the columns they lack from whoever reads them first. That
// reader waits for the table's lock once, and a refusal is not remembered for good.
import { test } from "node:test";
import assert from "node:assert/strict";
import { archiveColumnList } from "../src/api/lib/archive-union.ts";

const col = (name, i) => ({ columnName: name, ordinalPosition: i, dataType: "text" });

function database(refuse) {
  const archive = ["id", "archived_at"];
  const alters = [];
  return {
    alters,
    refuse,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind: (...a) => { args = a; return stmt; },
        all: async () => ({ results: (/_archive$/.test(args[0]) ? archive : ["id", "org_id", "photo", "note"]).map(col) }),
        run: async () => {
          if (/^ALTER/.test(sql)) {
            alters.push(sql);
            if (db.refuse) throw new Error("canceling statement due to lock timeout");
            for (const m of sql.matchAll(/EXISTS "(\w+)"/g)) archive.push(m[1]);
          }
          return { success: true, meta: { changes: 0 } };
        },
      };
      const db = this;
      return stmt;
    },
  };
}

test("all missing columns are added in one statement", async () => {
  const db = database(false);
  assert.equal(await archiveColumnList(db, "t_one", "t_one_archive"), '"id", "org_id", "photo", "note"');
  assert.equal(db.alters.length, 1);
  await archiveColumnList(db, "t_one", "t_one_archive");
  assert.equal(db.alters.length, 1, "known from then on");
});

test("refused: the list goes on without them, nobody waits again for a minute, then they are added", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  t.mock.method(console, "warn", () => {});
  const db = database(true);
  assert.equal(await archiveColumnList(db, "t_two", "t_two_archive"), '"id"');
  assert.equal(await archiveColumnList(db, "t_two", "t_two_archive"), '"id"');
  assert.equal(db.alters.length, 1);
  db.refuse = false;
  t.mock.timers.tick(61_000);
  assert.equal(await archiveColumnList(db, "t_two", "t_two_archive"), '"id", "org_id", "photo", "note"');
  assert.equal(db.alters.length, 2);
});
