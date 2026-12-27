// The indexes behind History reach the live database only through the app's own
// self-apply, and a database that refuses them must not take the page down.
// Whether Postgres uses them: tests/pg/worker-history-indexes.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureWorkerPerfIndices } from "../src/api/lib/worker-perf.ts";

const names = ["idx_piece_pics_pic1", "idx_piece_pics_pic2", "idx_job_cards_completed_day"];
const statements = (sql) => sql.split("\n").filter((l) => !l.startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);

test("the app applies what the migration file declares, and a refusal does not fail the read", async () => {
  const sent = [];
  let refuse = true;
  const db = {
    prepare: (sql) => {
      const stmt = {
        bind: () => stmt,
        all: async () => ({ results: [] }),
        run: async () => {
          sent.push(sql);
          if (refuse) throw new Error("canceling statement due to lock timeout");
          return {};
        },
      };
      return stmt;
    },
  };
  await ensureWorkerPerfIndices(db);
  assert.ok(sent.length > 0, "tried");
  refuse = false;
  sent.length = 0;
  await ensureWorkerPerfIndices(db);
  const declared = statements(readFileSync(new URL("../migrations-postgres/0277_worker_history_own_cards_indexes.sql", import.meta.url), "utf8"));
  assert.deepEqual(sent.filter((s) => names.some((n) => s.includes(n))), declared);
});
